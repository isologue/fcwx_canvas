package service

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
)

var ErrInvalidFileLog = errors.New("无效文件任务记录")

var fileLogKinds = map[string]bool{"ppt": true, "psd": true, "svg": true}
var fileLogStatuses = map[string]bool{"queued": true, "running": true, "success": true, "error": true}

// FileGenerationLogService 负责文件生成任务记录的存取。
//
// 记录本体是一段前端结构化的 JSON，后端只做整存整取，
// 另外在任务进入终态时补一条调用日志，便于管理后台统一排查。
type FileGenerationLogService struct {
	db         *gorm.DB
	aiCalls    *AiCallLogService
	downloader *RemoteDownloadService
	webdav     *WebdavService
}

func NewFileGenerationLogService(db *gorm.DB, aiCalls *AiCallLogService, downloader *RemoteDownloadService, webdav *WebdavService) *FileGenerationLogService {
	return &FileGenerationLogService{db: db, aiCalls: aiCalls, downloader: downloader, webdav: webdav}
}

// FileLogs 读取用户全部文件任务记录，按更新时间倒序。
func (s *FileGenerationLogService) FileLogs(userID string) ([]any, error) {
	var rows []string
	if err := s.db.Raw(`SELECT data_json::text FROM user_file_generation_logs WHERE user_id = ? ORDER BY updated_at DESC`, userID).Scan(&rows).Error; err != nil {
		return nil, err
	}
	logs := make([]any, 0, len(rows))
	for _, raw := range rows {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		var item any
		if err := json.Unmarshal([]byte(raw), &item); err != nil {
			continue
		}
		logs = append(logs, item)
	}
	return logs, nil
}

// SaveFileLog 保存一条文件任务记录，并补记终态调用日志。
func (s *FileGenerationLogService) SaveFileLog(userID string, raw map[string]any) error {
	if raw == nil {
		return ErrInvalidFileLog
	}
	logID, _ := raw["id"].(string)
	if logID == "" {
		return ErrInvalidFileLog
	}
	kind, _ := raw["kind"].(string)
	if !fileLogKinds[kind] {
		return ErrInvalidFileLog
	}
	status, _ := raw["status"].(string)
	if !fileLogStatuses[status] {
		return ErrInvalidFileLog
	}
	if _, ok := raw["model"].(string); !ok {
		return ErrInvalidFileLog
	}
	if _, ok := raw["prompt"].(string); !ok {
		return ErrInvalidFileLog
	}
	if _, ok := raw["createdAt"].(float64); !ok {
		return ErrInvalidFileLog
	}

	// files 与 storageError 由服务端维护，前端提交时不该覆盖，因此落库前清掉。
	payload := make(map[string]any, len(raw))
	for key, value := range raw {
		if key == "files" || key == "storageError" {
			continue
		}
		payload[key] = value
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	if err := s.db.Exec(`
		INSERT INTO user_file_generation_logs (user_id, log_id, data_json, updated_at)
		VALUES (?, ?, ?::jsonb, NOW())
		ON CONFLICT (user_id, log_id) DO UPDATE SET
			data_json = EXCLUDED.data_json || jsonb_strip_nulls(jsonb_build_object(
				'files', user_file_generation_logs.data_json->'files',
				'storageError', user_file_generation_logs.data_json->'storageError')),
			updated_at = NOW()`,
		userID, logID, encoded).Error; err != nil {
		return err
	}

	s.syncCallLog(userID, payload)
	return nil
}

// RemoveFileLogs 删除指定记录。
func (s *FileGenerationLogService) RemoveFileLogs(userID string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	return s.db.Exec(`DELETE FROM user_file_generation_logs WHERE user_id = ? AND log_id IN ?`, userID, ids).Error
}

// syncCallLog 只在终态补记调用日志；ID 固定，因此刷新或重试不会重复写。
func (s *FileGenerationLogService) syncCallLog(userID string, log map[string]any) {
	status, _ := log["status"].(string)
	if status != "success" && status != "error" {
		return
	}
	logID, _ := log["id"].(string)
	kind, _ := log["kind"].(string)
	model, _ := log["model"].(string)
	prompt, _ := log["prompt"].(string)

	// 模型名可能带 "渠道::模型" 前缀，日志里只留真实模型名。
	modelName := model
	if index := strings.LastIndex(model, "::"); index >= 0 {
		modelName = model[index+2:]
	}

	requestParams := map[string]any{
		"fileKind":             kind,
		"model":                modelName,
		"channelModel":         model,
		"prompt":               prompt,
		"client_task_id":       logID,
		"referenceImageCount":  log["referenceImageCount"],
	}
	var responseResult any
	if task, ok := log["task"]; ok {
		responseResult = task
	}

	var duration float64
	if task, ok := log["task"].(map[string]any); ok {
		if elapsed, ok := task["elapsed_seconds"].(float64); ok {
			duration = elapsed
		}
	}

	errorMessage := ""
	if status == "error" {
		errorMessage = "文件生成失败"
		if task, ok := log["task"].(map[string]any); ok {
			if errNode, ok := task["error"].(map[string]any); ok {
				if message, ok := errNode["message"].(string); ok && message != "" {
					errorMessage = message
				}
			}
		}
		if message, ok := log["error"].(string); ok && message != "" {
			errorMessage = message
		}
	}

	callStatus := "success"
	if status == "error" {
		callStatus = "failed"
	}
	label := strings.ToUpper(kind)
	if kind == "ppt" {
		label = "PPTX"
	}

	// 任务创建时间是毫秒时间戳，用作日志时间更贴近真实发生时刻。
	var createdAt *time.Time
	if millis, ok := log["createdAt"].(float64); ok && millis > 0 {
		ts := time.UnixMilli(int64(millis))
		createdAt = &ts
	}

	// 调用日志失败不应影响任务记录本身，因此忽略错误。
	_ = s.aiCalls.Record(RecordAiCallInput{
		ID:                              fileCallLogID(userID, logID),
		UserID:                          userID,
		Kind:                            "other",
		Model:                           modelName,
		Status:                          callStatus,
		Reason:                          "文件生成 / " + label,
		RequestParams:                   requestParams,
		ResponseResult:                  responseResult,
		ErrorMessage:                    errorMessage,
		DurationSeconds:                 duration,
		UpstreamDurationSeconds:         duration,
		LocalProcessingDurationSeconds:  0,
		CreatedAt:                       createdAt,
	})
}

// fileCallLogID 用固定格式生成日志 ID，重复保存只会命中同一条。
func fileCallLogID(userID, logID string) string {
	raw, _ := json.Marshal([]string{"editable-file", userID, logID})
	return string(raw)
}