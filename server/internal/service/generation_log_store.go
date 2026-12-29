package service

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"

	"gorm.io/gorm"
)

var (
	ErrInvalidLogKind        = errors.New("无效类型")
	ErrInvalidLogRecord      = errors.New("无效记录")
	ErrGenerationLogConflict = errors.New("会话已在其它页面更新或删除，请刷新记录后重试；本次未重新提交生成")
	ErrGenerationLogBusy     = errors.New("所选会话中还有任务正在进行，请等待完成或取消确认后再删除")
)

var generationLogKinds = map[string]bool{"image": true, "video": true}

// normalizeLogKind 校验类型，只有图片和视频有生成记录。
func normalizeLogKind(kind string) (string, error) {
	if !generationLogKinds[kind] {
		return "", ErrInvalidLogKind
	}
	return kind, nil
}

// Logs 读取某类生成记录；图片记录会顺带修复图片链接并补终态统计。
func (s *GenerationLogService) Logs(userID, kind string) ([]any, error) {
	kind, err := normalizeLogKind(kind)
	if err != nil {
		return nil, err
	}
	var raw string
	if err := s.db.Raw(`SELECT data_json::text FROM user_generation_logs WHERE user_id = ? AND kind = ? LIMIT 1`, userID, kind).
		Scan(&raw).Error; err != nil {
		return nil, err
	}
	logs := make([]any, 0)
	if strings.TrimSpace(raw) != "" && raw != "null" {
		if err := json.Unmarshal([]byte(raw), &logs); err != nil {
			return nil, err
		}
	}
	if kind == "image" {
		return s.RestoreLogs(userID, logs)
	}
	return logs, nil
}

// SaveLogs 覆盖保存整份记录。
func (s *GenerationLogService) SaveLogs(userID, kind string, logs []any) error {
	kind, err := normalizeLogKind(kind)
	if err != nil {
		return err
	}
	if kind == "image" {
		logs = compactLogList(logs)
	}
	payload, err := json.Marshal(logs)
	if err != nil {
		return err
	}
	return s.db.Exec(`INSERT INTO user_generation_logs (user_id, kind, data_json, updated_at)
		VALUES (?, ?, ?::jsonb, NOW())
		ON CONFLICT (user_id, kind) DO UPDATE SET data_json = EXCLUDED.data_json, updated_at = NOW()`,
		userID, kind, string(payload)).Error
}

// UpsertLog 只更新单条记录，避免整份覆盖把别的记录的终态冲掉。
func (s *GenerationLogService) UpsertLog(userID, kind string, log, base map[string]any) error {
	kind, err := normalizeLogKind(kind)
	if err != nil {
		return err
	}
	if log == nil {
		return ErrInvalidLogRecord
	}
	logID, _ := log["id"].(string)
	if logID == "" {
		return ErrInvalidLogRecord
	}
	if kind == "image" {
		log = CompactLogTraces(log)
		if base != nil {
			base = CompactLogTraces(base)
		}
	}
	return s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec(`INSERT INTO user_generation_logs (user_id, kind, data_json, updated_at)
			VALUES (?, ?, '[]'::jsonb, NOW()) ON CONFLICT (user_id, kind) DO NOTHING`, userID, kind).Error; err != nil {
			return err
		}
		var raw string
		if err := tx.Raw(`SELECT data_json::text FROM user_generation_logs WHERE user_id = ? AND kind = ? FOR UPDATE`, userID, kind).Scan(&raw).Error; err != nil {
			return err
		}
		var logs []any
		if err := json.Unmarshal([]byte(raw), &logs); err != nil {
			return err
		}
		index := -1
		for i, value := range logs {
			if entry, ok := value.(map[string]any); ok && entry["id"] == logID {
				index = i
				break
			}
		}
		var current map[string]any
		if index >= 0 {
			current = logs[index].(map[string]any)
		}
		merged, err := mergeGenerationLog(current, base, log)
		if err != nil {
			return err
		}
		if kind == "image" {
			items, _ := merged["items"].([]any)
			merged = finalizeImageLog(merged, items)
		}
		if index >= 0 {
			logs[index] = merged
		} else {
			logs = append([]any{merged}, logs...)
		}
		payload, err := json.Marshal(logs)
		if err != nil {
			return err
		}
		return tx.Exec(`UPDATE user_generation_logs SET data_json = ?::jsonb, updated_at = NOW() WHERE user_id = ? AND kind = ?`, string(payload), userID, kind).Error
	})
}

// 按条目合并本页实际改动；同条目冲突拒绝，不把迟到进度/旧操作覆盖到新任务。
func mergeGenerationLog(current, base, next map[string]any) (map[string]any, error) {
	current, base, next = persistentGenerationLog(current), persistentGenerationLog(base), persistentGenerationLog(next)
	if current == nil {
		if base != nil {
			return nil, ErrGenerationLogConflict
		}
		return next, nil
	}
	if base == nil || base["id"] != next["id"] {
		return nil, ErrGenerationLogConflict
	}
	out := make(map[string]any, len(current))
	for key, value := range current {
		out[key] = value
	}
	for key, value := range next {
		if reflect.DeepEqual(value, base[key]) {
			continue
		}
		switch key {
		case "items", "videos", "files", "audios":
			merged, err := mergeGenerationEntries(current[key], base[key], value)
			if err != nil {
				return nil, err
			}
			out[key] = merged
		default:
			out[key] = value
		}
	}
	return out, nil
}

// 稳定键才是产物身份；GET 和预览加载生成的展示字段不参与三方合并或持久化。
func persistentGenerationLog(log map[string]any) map[string]any {
	if log == nil {
		return nil
	}
	image := func(value any) any {
		original, ok := value.(map[string]any)
		key, _ := original["storageKey"].(string)
		if !ok || strings.TrimSpace(key) == "" {
			return value
		}
		copy := make(map[string]any, len(original))
		for key, value := range original {
			copy[key] = value
		}
		copy["dataUrl"] = ""
		delete(copy, "resourceDeleted")
		return copy
	}
	out := make(map[string]any, len(log))
	for key, value := range log {
		out[key] = value
	}
	for _, field := range []string{"items", "images"} {
		if list, ok := log[field].([]any); ok {
			copy := make([]any, 0, len(list))
			for _, value := range list {
				if field == "items" {
					if item, ok := value.(map[string]any); ok {
						entry := make(map[string]any, len(item))
						for key, value := range item {
							entry[key] = value
						}
						if value, exists := item["image"]; exists {
							entry["image"] = image(value)
						}
						value = entry
					}
				} else {
					value = image(value)
				}
				copy = append(copy, value)
			}
			out[field] = copy
		}
	}
	return out
}

func mergeGenerationEntries(currentValue, baseValue, nextValue any) ([]any, error) {
	current, _ := currentValue.([]any)
	base, _ := baseValue.([]any)
	next, ok := nextValue.([]any)
	if !ok {
		return nil, ErrInvalidLogRecord
	}
	byID := func(list []any) map[string]map[string]any {
		out := make(map[string]map[string]any)
		for _, raw := range list {
			if item, ok := raw.(map[string]any); ok {
				if id, _ := item["id"].(string); id != "" {
					out[id] = item
				}
			}
		}
		return out
	}
	previous, incoming, stored := byID(base), byID(next), byID(current)
	for id, item := range incoming {
		if reflect.DeepEqual(item, previous[id]) {
			continue
		}
		old, exists := stored[id]
		if prior, had := previous[id]; had {
			if !exists {
				return nil, ErrGenerationLogConflict
			}
			if (old["status"] == "success" || old["status"] == "failed") && old["status"] != prior["status"] && old["status"] != item["status"] {
				return nil, ErrGenerationLogConflict
			}
			for _, key := range []string{"jobId", "taskCreatedAt"} {
				if !reflect.DeepEqual(old[key], prior[key]) && !reflect.DeepEqual(old[key], item[key]) {
					return nil, ErrGenerationLogConflict
				}
			}
			for _, key := range []string{"requestMeta", "meta"} {
				oldMeta, _ := old[key].(map[string]any)
				priorMeta, _ := prior[key].(map[string]any)
				nextMeta, _ := item[key].(map[string]any)
				if oldMeta["submitId"] != priorMeta["submitId"] && oldMeta["submitId"] != nextMeta["submitId"] {
					return nil, ErrGenerationLogConflict
				}
			}
			// 只比较本次改变的字段；GET 修复链接等无关加工不构成覆盖授权。
			for key := range prior {
				if _, kept := item[key]; !kept && !reflect.DeepEqual(old[key], prior[key]) {
					return nil, ErrGenerationLogConflict
				}
			}
			merged := make(map[string]any, len(old))
			for key, value := range old {
				merged[key] = value
			}
			for key := range prior {
				if _, kept := item[key]; !kept {
					delete(merged, key)
				}
			}
			for key, value := range item {
				if reflect.DeepEqual(value, prior[key]) {
					continue
				}
				if !reflect.DeepEqual(old[key], prior[key]) && !reflect.DeepEqual(old[key], value) {
					return nil, ErrGenerationLogConflict
				}
				merged[key] = value
			}
			stored[id] = merged
		} else {
			if exists && !reflect.DeepEqual(old, item) {
				return nil, ErrGenerationLogConflict
			}
			stored[id] = item
		}
	}
	for id, prior := range previous {
		if incoming[id] != nil {
			continue
		}
		if stored[id] != nil && !reflect.DeepEqual(stored[id], prior) {
			return nil, ErrGenerationLogConflict
		}
		delete(stored, id)
	}
	out := make([]any, 0, len(stored))
	for _, list := range [][]any{current, next} {
		for _, raw := range list {
			item, _ := raw.(map[string]any)
			id, _ := item["id"].(string)
			if value, exists := stored[id]; exists {
				out = append(out, value)
				delete(stored, id)
			}
		}
	}
	return out, nil
}

// RemoveLogs 从数组里删掉指定 id 的记录。
func (s *GenerationLogService) RemoveLogs(userID, kind string, ids []string) error {
	kind, err := normalizeLogKind(kind)
	if err != nil {
		return err
	}
	if len(ids) == 0 {
		return nil
	}
	// 不能直接把 []string 丢给 ANY(?)：驱动会按字符串编码，Postgres 报
	// "malformed array literal"。这里展开成普通占位符，行为最稳定。
	placeholders := make([]string, len(ids))
	args := make([]any, 0, len(ids)+2)
	for i, id := range ids {
		placeholders[i] = "?"
		args = append(args, id)
	}
	args = append(args, userID, kind)
	return s.db.Transaction(func(tx *gorm.DB) error {
		var raw string
		if err := tx.Raw(`SELECT data_json::text FROM user_generation_logs WHERE user_id = ? AND kind = ? FOR UPDATE`, userID, kind).Scan(&raw).Error; err != nil {
			return err
		}
		if raw == "" {
			return nil
		}
		var logs []map[string]any
		if err := json.Unmarshal([]byte(raw), &logs); err != nil {
			return err
		}
		for _, log := range logs {
			id, _ := log["id"].(string)
			for _, target := range ids {
				if id == target && generationLogBusy(log) {
					return ErrGenerationLogBusy
				}
			}
		}
		return tx.Exec(`UPDATE user_generation_logs SET data_json = COALESCE(
			(SELECT jsonb_agg(item) FROM jsonb_array_elements(data_json) item
			 WHERE NOT (item->>'id' IN (`+strings.Join(placeholders, ", ")+`))), '[]'::jsonb),
			updated_at = NOW()
		WHERE user_id = ? AND kind = ?`, args...).Error
	})
}

func generationLogBusy(log map[string]any) bool {
	for _, field := range []string{"items", "videos", "files", "audios"} {
		list, _ := log[field].([]any)
		for _, value := range list {
			item, _ := value.(map[string]any)
			status, _ := item["status"].(string)
			if field == "items" && status != "success" && status != "failed" || field != "items" && status == "pending" {
				return true
			}
		}
	}
	return false
}

// compactLogList 批量压缩图片记录。
func compactLogList(logs []any) []any {
	out := make([]any, 0, len(logs))
	for _, raw := range logs {
		if log, ok := raw.(map[string]any); ok {
			out = append(out, persistentGenerationLog(CompactLogTraces(log)))
			continue
		}
		out = append(out, raw)
	}
	return out
}
