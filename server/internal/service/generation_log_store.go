package service

import (
	"encoding/json"
	"errors"
	"strings"
)

var (
	ErrInvalidLogKind   = errors.New("无效类型")
	ErrInvalidLogRecord = errors.New("无效记录")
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
func (s *GenerationLogService) UpsertLog(userID, kind string, log map[string]any) error {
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
	}
	payload, err := json.Marshal(log)
	if err != nil {
		return err
	}
	// 用「新记录 + 其余旧记录」重组数组，天然实现按 id 覆盖。
	return s.db.Exec(`INSERT INTO user_generation_logs (user_id, kind, data_json, updated_at)
		VALUES (?, ?, jsonb_build_array(?::jsonb), NOW())
		ON CONFLICT (user_id, kind) DO UPDATE SET
			data_json = jsonb_build_array(?::jsonb) || COALESCE(
				(SELECT jsonb_agg(item) FROM jsonb_array_elements(user_generation_logs.data_json) item
				 WHERE item->>'id' <> ?), '[]'::jsonb),
			updated_at = NOW()`,
		userID, kind, string(payload), string(payload), logID).Error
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
	return s.db.Exec(`UPDATE user_generation_logs SET data_json = COALESCE(
			(SELECT jsonb_agg(item) FROM jsonb_array_elements(data_json) item
			 WHERE NOT (item->>'id' IN (`+strings.Join(placeholders, ", ")+`))), '[]'::jsonb),
			updated_at = NOW()
		WHERE user_id = ? AND kind = ?`, args...).Error
}

// compactLogList 批量压缩图片记录。
func compactLogList(logs []any) []any {
	out := make([]any, 0, len(logs))
	for _, raw := range logs {
		if log, ok := raw.(map[string]any); ok {
			out = append(out, CompactLogTraces(log))
			continue
		}
		out = append(out, raw)
	}
	return out
}
