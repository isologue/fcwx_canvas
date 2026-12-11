package service

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"
)

// 可编辑文件任务产物的固定类型映射。
var editableFileMimes = map[string]string{
	"ppt": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	"psd": "image/vnd.adobe.photoshop",
	"svg": "image/svg+xml",
}

// StoreFileResources 把文件任务的产物（主文件与素材 ZIP）转存到本站存储。
//
// 上游返回的通常是一次性链接，过期后用户就下载不到了，所以任务成功后要
// 立刻抓回本地；同一任务的重复调用会复用已保存的文件，不会重复下载。
func (s *FileGenerationLogService) StoreFileResources(ctx context.Context, userID, logID string) (map[string]any, error) {
	var output map[string]any
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var raw string
		// 锁住这条记录，避免同一任务的多个请求并发转存同一份文件。
		if err := tx.Raw(`SELECT data_json::text FROM user_file_generation_logs
			WHERE user_id = ? AND log_id = ? FOR UPDATE`, userID, logID).Scan(&raw).Error; err != nil {
			return err
		}
		if strings.TrimSpace(raw) == "" {
			return nil
		}
		var log map[string]any
		if err := json.Unmarshal([]byte(raw), &log); err != nil {
			return err
		}
		if status, _ := log["status"].(string); status != "success" {
			output = log
			return nil
		}

		kind, _ := log["kind"].(string)
		files, _ := log["files"].(map[string]any)
		if files == nil {
			files = map[string]any{}
		}
		task, _ := log["task"].(map[string]any)
		result, _ := task["result"].(map[string]any)

		var problems []string
		for _, role := range []string{"primary", "zip"} {
			var originURL string
			if role == "primary" {
				originURL, _ = result["primary_url"].(string)
			} else {
				originURL, _ = result["zip_url"].(string)
				if originURL == "" {
					// 没有素材包时跳过，不算失败。
					continue
				}
			}
			if err := s.storeOneFile(ctx, tx, userID, logID, role, originURL, kind, files); err != nil {
				label := "主文件："
				if role == "zip" {
					label = "素材 ZIP："
				}
				problems = append(problems, label+err.Error())
			}
		}

		log["files"] = files
		if len(problems) > 0 {
			log["storageError"] = strings.Join(problems, "；")
		} else {
			delete(log, "storageError")
		}

		payload, err := json.Marshal(log)
		if err != nil {
			return err
		}
		if err := tx.Exec(`UPDATE user_file_generation_logs SET data_json = ?::jsonb, updated_at = NOW()
			WHERE user_id = ? AND log_id = ?`, string(payload), userID, logID).Error; err != nil {
			return err
		}
		output = log
		return nil
	})
	if err != nil {
		return nil, err
	}
	return output, nil
}

// storeOneFile 处理单个角色的文件：已存在则复用，否则下载校验后落库。
func (s *FileGenerationLogService) storeOneFile(ctx context.Context, tx *gorm.DB, userID, logID, role, originURL, kind string, files map[string]any) error {
	digest := sha256.Sum256([]byte(logID))
	storageKey := "file:" + hex.EncodeToString(digest[:]) + ":" + role

	mimeType := editableFileMimes[kind]
	if role == "zip" {
		mimeType = "application/zip"
	}
	if mimeType == "" {
		return errors.New("未知的文件类型")
	}

	// 已落库就直接复用，避免重复下载外部大文件。
	var existing struct {
		Bytes int64
	}
	if err := tx.Raw(`SELECT bytes FROM user_files WHERE user_id = ? AND storage_key = ?`, userID, storageKey).
		Scan(&existing).Error; err != nil {
		return err
	}
	if existing.Bytes > 0 {
		entry := map[string]any{"storageKey": storageKey, "mimeType": mimeType, "bytes": existing.Bytes}
		if previous, ok := files[role].(map[string]any); ok {
			if url, ok := previous["url"].(string); ok && url != "" {
				entry["url"] = url
			}
		}
		files[role] = entry
		return nil
	}

	content, actualMime, err := s.fetchFile(ctx, originURL)
	if err != nil {
		return err
	}
	if err := validateFileContent(content, actualMime, mimeType); err != nil {
		return err
	}

	if err := tx.Exec(`INSERT INTO user_files (user_id, storage_key, mime_type, bytes, content, updated_at)
		VALUES (?, ?, ?, ?, ?, NOW())
		ON CONFLICT (user_id, storage_key) DO UPDATE SET mime_type = EXCLUDED.mime_type,
			bytes = EXCLUDED.bytes, content = EXCLUDED.content, updated_at = NOW()`,
		userID, storageKey, mimeType, len(content), content).Error; err != nil {
		return err
	}

	entry := map[string]any{
		"storageKey": storageKey,
		"mimeType":   mimeType,
		"bytes":      len(content),
	}
	// WebDAV 是可选镜像，失败不影响本地已保存的文件。
	if publicURL, err := s.webdav.Upload(userID, storageKey, mimeType, "generated-file", content); err == nil && publicURL != "" {
		entry["url"] = publicURL
	}
	files[role] = entry
	return nil
}

// fetchFile 从本地已有文件或远端地址取内容。
func (s *FileGenerationLogService) fetchFile(ctx context.Context, originURL string) ([]byte, string, error) {
	target, ok := ParseRemoteMediaURL(strings.TrimSpace(originURL))
	if !ok {
		return nil, "", errors.New("上游文件链接格式错误")
	}
	media, err := s.downloader.Download(ctx, target, "file")
	if err != nil {
		return nil, "", err
	}
	return media.Content, media.ContentType, nil
}

// validateFileContent 拒绝空内容与"错误页面"（上游常见把 4xx 渲染成 HTML）。
func validateFileContent(content []byte, contentType, mimeType string) error {
	if len(content) == 0 {
		return errors.New("上游返回空文件或错误页面，未保存资源")
	}
	if strings.Contains(contentType, "application/json") || strings.Contains(contentType, "text/html") {
		return errors.New("上游返回空文件或错误页面，未保存资源")
	}
	head := strings.TrimSpace(string(content[:min(512, len(content))]))
	lower := strings.ToLower(head)
	if strings.HasPrefix(lower, "<!doctype html") || strings.HasPrefix(lower, "<html") ||
		strings.HasPrefix(head, "{") || strings.HasPrefix(head, "[") {
		return errors.New("上游返回空文件或错误页面，未保存资源")
	}
	// ZIP 与 PPTX 本质都是压缩包，能正常打开才算有效文件。
	if mimeType == "application/zip" || mimeType == editableFileMimes["ppt"] {
		if _, err := zip.NewReader(bytes.NewReader(content), int64(len(content))); err != nil {
			return errors.New("上游返回的压缩文件无效或不完整，未保存资源")
		}
	}
	return nil
}

// StoreFileResourcesFromURLs 按「任务 id + 类型 + 产物地址」直接转存，
// 供快速创作这类没有服务端文件任务记录的场景使用；storageKey 由任务 id 派生，重复调用不会重复下载。
func (s *FileGenerationLogService) StoreFileResourcesFromURLs(ctx context.Context, userID, taskID, kind, primaryURL, zipURL string) (map[string]any, error) {
	if strings.TrimSpace(taskID) == "" {
		return nil, errors.New("缺少任务 ID")
	}
	if _, ok := editableFileMimes[kind]; !ok {
		return nil, errors.New("未知的文件类型")
	}
	files := map[string]any{}
	err := s.db.Transaction(func(tx *gorm.DB) error {
		if url := strings.TrimSpace(primaryURL); url != "" {
			if err := s.storeOneFile(ctx, tx, userID, taskID, "primary", url, kind, files); err != nil {
				return err
			}
		}
		if url := strings.TrimSpace(zipURL); url != "" {
			if err := s.storeOneFile(ctx, tx, userID, taskID, "zip", url, kind, files); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return files, nil
}
