package service

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"

	"gorm.io/gorm"
)

/*
 * 旧工作台历史记录迁移。
 *
 * 「视频创作」把记录写在 user_generation_logs(kind='video')，「PPT/PSD」写在
 * user_file_generation_logs。两个页面下线后这些数据在用户端既看不到也删不掉，
 * 所以启动时把能识别的记录转换成统一的生成记录（kind='image'，里面带 videos / files），
 * 迁移完删掉源数据。转换不了的记录直接丢弃，避免留下僵尸行。
 */

// MigrateLegacyWorkbenchLogs 把旧视频 / 文件工作台的历史记录合并进统一记录。
func MigrateLegacyWorkbenchLogs(db *gorm.DB) (int, error) {
	moved, err := migrateLegacyVideoLogs(db)
	if err != nil {
		return moved, err
	}
	fileMoved, err := migrateLegacyFileLogs(db)
	return moved + fileMoved, err
}

func migrateLegacyVideoLogs(db *gorm.DB) (int, error) {
	var rows []struct {
		UserID string
		Data   string
	}
	if err := db.Raw(`SELECT user_id, data_json::text AS data FROM user_generation_logs WHERE kind = 'video'`).Scan(&rows).Error; err != nil {
		return 0, err
	}
	moved := 0
	for _, row := range rows {
		var items []map[string]any
		if err := json.Unmarshal([]byte(row.Data), &items); err != nil {
			continue
		}
		converted := make([]map[string]any, 0, len(items))
		for _, item := range items {
			if log, ok := convertLegacyVideoLog(item); ok {
				converted = append(converted, log)
			}
		}
		if len(converted) > 0 {
			if err := mergeUnifiedLogs(db, row.UserID, "image", converted); err != nil {
				return moved, err
			}
			moved += len(converted)
		}
		if err := db.Exec(`DELETE FROM user_generation_logs WHERE user_id = ? AND kind = 'video'`, row.UserID).Error; err != nil {
			return moved, err
		}
	}
	return moved, nil
}

func migrateLegacyFileLogs(db *gorm.DB) (int, error) {
	var rows []struct {
		UserID string
		LogID  string
		Data   string
	}
	if err := db.Raw(`SELECT user_id, log_id, data_json::text AS data FROM user_file_generation_logs`).Scan(&rows).Error; err != nil {
		return 0, err
	}
	byUser := map[string][]map[string]any{}
	for _, row := range rows {
		var item map[string]any
		if err := json.Unmarshal([]byte(row.Data), &item); err != nil {
			continue
		}
		if log, ok := convertLegacyFileLog(item, row.LogID); ok {
			byUser[row.UserID] = append(byUser[row.UserID], log)
		}
	}
	moved := 0
	for userID, logs := range byUser {
		if err := mergeUnifiedLogs(db, userID, "image", logs); err != nil {
			return moved, err
		}
		moved += len(logs)
	}
	// 能转换的都搬完了，源表整表清掉（转换失败的记录也不再保留）。
	return moved, db.Exec(`DELETE FROM user_file_generation_logs`).Error
}

// mergeUnifiedLogs 把转换好的记录按 id 去重后并入用户的统一记录数组。
func mergeUnifiedLogs(db *gorm.DB, userID, kind string, incoming []map[string]any) error {
	if len(incoming) == 0 {
		return nil
	}
	var raw string
	if err := db.Raw(`SELECT data_json::text FROM user_generation_logs WHERE user_id = ? AND kind = ?`, userID, kind).Scan(&raw).Error; err != nil {
		return err
	}
	existing := make([]map[string]any, 0)
	if strings.TrimSpace(raw) != "" {
		if err := json.Unmarshal([]byte(raw), &existing); err != nil {
			return err
		}
	}
	seen := map[string]bool{}
	for _, item := range existing {
		if id, ok := item["id"].(string); ok {
			seen[id] = true
		}
	}
	for _, item := range incoming {
		if id, ok := item["id"].(string); ok && seen[id] {
			continue
		}
		existing = append(existing, item)
	}
	payload, err := json.Marshal(existing)
	if err != nil {
		return err
	}
	return db.Exec(`INSERT INTO user_generation_logs (user_id, kind, data_json, updated_at)
		VALUES (?, ?, ?::jsonb, NOW())
		ON CONFLICT (user_id, kind) DO UPDATE SET data_json = EXCLUDED.data_json, updated_at = NOW()`,
		userID, kind, string(payload)).Error
}

// convertLegacyVideoLog 把旧视频记录转成统一记录结构。
func convertLegacyVideoLog(item map[string]any) (map[string]any, bool) {
	id, _ := item["id"].(string)
	if id == "" {
		return nil, false
	}
	config, _ := item["config"].(map[string]any)
	prompt, _ := item["prompt"].(string)
	title, _ := item["title"].(string)
	if title == "" {
		title = prompt
	}
	createdAt := toInt64(item["createdAt"])
	if createdAt == 0 {
		createdAt = time.Now().UnixMilli()
	}
	status := unifiedStatus(item["status"])
	video, _ := item["video"].(map[string]any)
	videoResult := map[string]any{
		"id":     id + "-video",
		"status": mediaStatus(status),
		"meta": map[string]any{
			"model":      item["model"],
			"resolution": firstString(config["vquality"], item["resolution"]),
			"seconds":    firstString(config["videoSeconds"], item["seconds"]),
			"size":       firstString(config["size"], item["size"]),
		},
	}
	if storageKey := legacyStringValue(video["storageKey"]); storageKey != "" {
		videoResult["storageKey"] = storageKey
		videoResult["url"] = storageFileURL(storageKey)
	} else if videoURL := legacyStringValue(video["url"]); videoURL != "" {
		videoResult["url"] = videoURL
	}
	if text := legacyStringValue(item["error"]); text != "" {
		videoResult["error"] = text
	}
	return map[string]any{
		"id":           id,
		"createdAt":    createdAt,
		"title":        title,
		"prompt":       prompt,
		"time":         firstString(item["time"], time.UnixMilli(createdAt).Format("2006/1/2 15:04:05")),
		"model":        item["model"],
		"config":       unifiedConfig(item["model"], config),
		"references":   arrayValue(item["references"]),
		"durationMs":   item["durationMs"],
		"successCount": boolToInt(status == "成功"),
		"failCount":    boolToInt(status == "失败"),
		"imageCount":   0,
		"size":         firstString(config["size"], item["size"]),
		"quality":      "",
		"resolution":   firstString(config["vquality"], item["resolution"]),
		"status":       status,
		"items":        []any{},
		"images":       []any{},
		"thumbnails":   []any{},
		"videos":       []any{videoResult},
	}, true
}

// convertLegacyFileLog 把旧 PPT/PSD 记录转成统一记录结构。
func convertLegacyFileLog(item map[string]any, logID string) (map[string]any, bool) {
	id, _ := item["id"].(string)
	if id == "" {
		id = logID
	}
	if id == "" {
		return nil, false
	}
	kind, _ := item["kind"].(string)
	if kind == "" {
		kind = "ppt"
	}
	prompt, _ := item["prompt"].(string)
	title, _ := item["title"].(string)
	if title == "" {
		title = prompt
	}
	createdAt := toInt64(item["createdAt"])
	if createdAt == 0 {
		createdAt = time.Now().UnixMilli()
	}
	task, _ := item["task"].(map[string]any)
	result, _ := task["result"].(map[string]any)
	files, _ := item["files"].(map[string]any)
	primary, _ := files["primary"].(map[string]any)
	zip, _ := files["zip"].(map[string]any)
	status := unifiedStatus(task["status"])
	if raw, _ := item["status"].(string); raw == "success" {
		status = "成功"
	} else if raw == "error" {
		status = "失败"
	}

	fileResult := map[string]any{
		"id":     id + "-file",
		"status": mediaStatus(status),
		"name":   title + legacyFileExtension(kind),
		"meta":   map[string]any{"model": item["model"], "kind": kind},
	}
	if storageKey := legacyStringValue(primary["storageKey"]); storageKey != "" {
		fileResult["storageKey"] = storageKey
		fileResult["url"] = storageFileURL(storageKey)
	} else if primaryURL := legacyStringValue(result["primary_url"]); primaryURL != "" {
		fileResult["url"] = primaryURL
	}
	if zipStorageKey := legacyStringValue(zip["storageKey"]); zipStorageKey != "" {
		fileResult["zipStorageKey"] = zipStorageKey
		fileResult["zipUrl"] = storageFileURL(zipStorageKey)
	} else if zipURL := legacyStringValue(result["zip_url"]); zipURL != "" {
		fileResult["zipUrl"] = zipURL
	}
	if errInfo, ok := task["error"].(map[string]any); ok {
		if text := legacyStringValue(errInfo["message"]); text != "" {
			fileResult["error"] = text
		}
	}
	if text := legacyStringValue(item["error"]); text != "" && fileResult["error"] == nil {
		fileResult["error"] = text
	}
	return map[string]any{
		"id":           id,
		"createdAt":    createdAt,
		"title":        title,
		"prompt":       prompt,
		"time":         time.UnixMilli(createdAt).Format("2006/1/2 15:04:05"),
		"model":        item["model"],
		"config":       unifiedConfig(item["model"], nil),
		"references":   []any{},
		"durationMs":   float64(toInt64(task["elapsed_seconds"])) * 1000,
		"successCount": boolToInt(status == "成功"),
		"failCount":    boolToInt(status == "失败"),
		"imageCount":   0,
		"size":         "",
		"quality":      "",
		"resolution":   "",
		"status":       status,
		"items":        []any{},
		"images":       []any{},
		"thumbnails":   []any{},
		"files":        []any{fileResult},
	}, true
}

func unifiedConfig(model any, source map[string]any) map[string]any {
	config := map[string]any{"model": model, "imageModel": "", "quality": "", "resolution": "", "size": "", "count": "1"}
	if source == nil {
		return config
	}
	if value := firstString(source["vquality"], source["resolution"]); value != "" {
		config["resolution"] = value
	}
	if value := legacyStringValue(source["size"]); value != "" {
		config["size"] = value
	}
	if value := legacyStringValue(source["videoModel"]); value != "" {
		config["model"] = value
	}
	return config
}

func unifiedStatus(value any) string {
	switch legacyStringValue(value) {
	case "成功", "success", "completed":
		return "成功"
	case "失败", "error", "failed":
		return "失败"
	}
	return "生成中"
}

func mediaStatus(logStatus string) string {
	switch logStatus {
	case "成功":
		return "success"
	case "失败":
		return "failed"
	}
	return "pending"
}

func legacyFileExtension(kind string) string {
	switch kind {
	case "psd":
		return ".psd"
	case "svg":
		return ".svg"
	}
	return ".pptx"
}

func storageFileURL(storageKey string) string {
	return "/go-api/storage/files/" + url.PathEscape(storageKey)
}

func arrayValue(value any) any {
	if list, ok := value.([]any); ok {
		return list
	}
	return []any{}
}

func legacyStringValue(value any) string {
	text, _ := value.(string)
	return strings.TrimSpace(text)
}

func firstString(values ...any) string {
	for _, value := range values {
		if text := legacyStringValue(value); text != "" {
			return text
		}
	}
	return ""
}

func toInt64(value any) int64 {
	switch typed := value.(type) {
	case float64:
		return int64(typed)
	case int64:
		return typed
	case int:
		return int64(typed)
	case json.Number:
		number, _ := typed.Int64()
		return number
	case string:
		number, err := parseInt64(typed)
		if err == nil {
			return number
		}
	}
	return 0
}

func parseInt64(text string) (int64, error) {
	var parsed int64
	_, err := fmt.Sscan(text, &parsed)
	return parsed, err
}

func boolToInt(value bool) int {
	if value {
		return 1
	}
	return 0
}
