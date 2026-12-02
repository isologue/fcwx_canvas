package service

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// storedPrompt 是从库里读出的既有条目，用于判断内容是否变化。
type storedPrompt struct {
	ID          string
	ContentHash string
	Status      string
}

// resourceID 复刻既有的资源 ID 规则：来源 + 身份 + 类型 + 角色 + 序号 的哈希。
func promptResourceID(sourceID, identityKey, kind, role string, index int) string {
	raw := fmt.Sprintf("%s\n%s\n%s\n%s\n%d", sourceID, identityKey, kind, role, index)
	digest := sha256.Sum256([]byte(raw))
	return "prompt:" + hex.EncodeToString(digest[:])
}

// listDeletedIdentityKeys 返回被管理员删除过的身份键，同步时要跳过它们。
func (s *PromptSyncService) listDeletedIdentityKeys(sourceID string) (map[string]bool, error) {
	var rows []string
	err := s.db.Raw(`SELECT identity_key FROM prompt_resources
		WHERE source_id = ? AND kind = 'prompt' AND status = ?`, sourceID, model.PromptStatusAdminDel).
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(rows))
	for _, key := range rows {
		out[key] = true
	}
	return out, nil
}

// readStoredPrompt 读取既有条目，不存在时返回 nil。
func (s *PromptSyncService) readStoredPrompt(sourceID, identityKey string) (*storedPrompt, error) {
	var row struct {
		ID          string
		ContentHash string
		Status      string
	}
	err := s.db.Raw(`SELECT id, content_hash, status FROM prompt_resources
		WHERE source_id = ? AND identity_key = ? AND kind = 'prompt' LIMIT 1`, sourceID, identityKey).
		Scan(&row).Error
	if err != nil {
		return nil, err
	}
	if row.ID == "" {
		return nil, nil
	}
	return &storedPrompt{ID: row.ID, ContentHash: row.ContentHash, Status: row.Status}, nil
}

// touchStoredPrompt 只更新"还在上游"的标记，不做整条重写。
func (s *PromptSyncService) touchStoredPrompt(sourceID, identityKey, sourceName string) error {
	return s.db.Exec(`UPDATE prompt_resources
		SET source_name = ?, status = ?, last_seen_at = NOW(), deleted_at = NULL, updated_at = NOW()
		WHERE source_id = ? AND identity_key = ? AND kind = 'prompt' AND status <> ?`,
		sourceName, model.PromptStatusActive, sourceID, identityKey, model.PromptStatusAdminDel).Error
}

// promptBundleInput 是写入一条提示词及其配图的入参。
type promptBundleInput struct {
	SourceID    string
	SourceName  string
	PromptID    string
	IdentityKey string
	Title       string
	SourceURL   string
	Data        RawPrompt
	ContentHash string
	Images      []promptImageInput
}

// upsertPromptBundle 在一个事务里写入提示词与配图。
//
// 配图采用「先删后插」而不是逐张 upsert：上游可能删掉某张参考图，
// 只做 upsert 会留下残余的旧图。
func (s *PromptSyncService) upsertPromptBundle(input promptBundleInput) error {
	payload, err := json.Marshal(input.Data)
	if err != nil {
		return err
	}
	return s.db.Transaction(func(tx *gorm.DB) error {
		// 管理员删过的条目是墓碑，不能被上游数据复活。
		var tombstone int
		if err := tx.Raw(`SELECT 1 FROM prompt_resources
			WHERE source_id = ? AND identity_key = ? AND kind = 'prompt' AND status = ? LIMIT 1`,
			input.SourceID, input.IdentityKey, model.PromptStatusAdminDel).Scan(&tombstone).Error; err != nil {
			return err
		}
		if tombstone == 1 {
			return nil
		}

		if err := tx.Exec(`INSERT INTO prompt_resources
			(id, source_id, source_name, prompt_id, identity_key, kind, status, title, source_url, data_json, content_hash, last_seen_at)
			VALUES (?, ?, ?, ?, ?, 'prompt', ?, ?, ?, ?::jsonb, ?, NOW())
			ON CONFLICT (source_id, identity_key, kind, image_role, image_index) DO UPDATE SET
				id = EXCLUDED.id, source_name = EXCLUDED.source_name, prompt_id = EXCLUDED.prompt_id,
				status = EXCLUDED.status, title = EXCLUDED.title, source_url = EXCLUDED.source_url,
				data_json = EXCLUDED.data_json, content_hash = EXCLUDED.content_hash,
				last_seen_at = NOW(), deleted_at = NULL, updated_at = NOW()`,
			promptResourceID(input.SourceID, input.IdentityKey, model.PromptKindPrompt, "", 0),
			input.SourceID, input.SourceName, input.PromptID, input.IdentityKey,
			model.PromptStatusActive, input.Title, input.SourceURL, string(payload), input.ContentHash).Error; err != nil {
			return err
		}

		var customCover int
		if err := tx.Raw(`SELECT count(*) FROM prompt_resources
			WHERE source_id = ? AND identity_key = ? AND kind = 'image' AND image_role = ? AND source_url = 'custom'`,
			input.SourceID, input.IdentityKey, model.PromptImageRoleCover).Scan(&customCover).Error; err != nil {
			return err
		}

		if err := tx.Exec(`DELETE FROM prompt_resources WHERE source_id = ? AND identity_key = ? AND kind = 'image' AND source_url <> 'custom'`,
			input.SourceID, input.IdentityKey).Error; err != nil {
			return err
		}
		for _, image := range input.Images {
			// 用户上传的封面优先，后续同步不覆盖。
			if customCover > 0 && image.Role == model.PromptImageRoleCover {
				continue
			}
			if err := tx.Exec(`INSERT INTO prompt_resources
				(id, source_id, source_name, prompt_id, identity_key, kind, image_role, image_index, status, title, source_url, mime_type, bytes, content, content_hash, last_seen_at)
				VALUES (?, ?, ?, ?, ?, 'image', ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
				promptResourceID(input.SourceID, input.IdentityKey, model.PromptKindImage, image.Role, image.Index),
				input.SourceID, input.SourceName, input.PromptID, input.IdentityKey,
				image.Role, image.Index, model.PromptStatusActive, input.Title, image.SourceURL,
				image.MimeType, len(image.Content), image.Content, image.ContentHash).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

// markMissingPrompts 把本次没见到的条目标记为上游已缺失。
func (s *PromptSyncService) markMissingPrompts(sourceID string, seen []string) error {
	if len(seen) == 0 {
		return s.db.Exec(`UPDATE prompt_resources SET status = ?, updated_at = NOW()
			WHERE source_id = ? AND kind = 'prompt' AND status = ?`,
			model.PromptStatusMissing, sourceID, model.PromptStatusActive).Error
	}
	return s.db.Exec(`UPDATE prompt_resources SET status = ?, updated_at = NOW()
		WHERE source_id = ? AND kind = 'prompt' AND status = ? AND NOT (identity_key IN ?)`,
		model.PromptStatusMissing, sourceID, model.PromptStatusActive, seen).Error
}

// countVisiblePrompts 统计用户可见的条目数。
func (s *PromptSyncService) countVisiblePrompts(sourceID string) (int, error) {
	var count int64
	err := s.db.Model(&model.PromptResource{}).
		Where("source_id = ? AND kind = 'prompt' AND status IN ?", sourceID, []string{model.PromptStatusActive, model.PromptStatusMissing}).
		Count(&count).Error
	return int(count), err
}
