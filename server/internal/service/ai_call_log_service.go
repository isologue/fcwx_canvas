package service

import (
	"encoding/json"
	"net/url"
	"strings"
	"time"

	"gorm.io/gorm"
)

// 单条请求/响应参数上限。超过后只保留预览，避免一条日志把表撑爆。
const maxAiCallParamBytes = 2 * 1024 * 1024

var aiCallKinds = map[string]bool{"image": true, "video": true, "audio": true, "text": true, "other": true}
var aiCallStatuses = map[string]bool{"pending": true, "success": true, "failed": true}

// AiCallLog 是对外的日志结构，字段名与前端保持一致。
type AiCallLog struct {
	ID                             string  `json:"id"`
	UserID                         string  `json:"userId"`
	Username                       string  `json:"username"`
	Kind                           string  `json:"kind"`
	Model                          string  `json:"model"`
	APIPath                        string  `json:"apiPath"`
	Status                         string  `json:"status"`
	Reason                         string  `json:"reason"`
	RequestParams                  any     `json:"requestParams"`
	ResponseResult                 any     `json:"responseResult"`
	ErrorMessage                   *string `json:"errorMessage"`
	DurationSeconds                float64 `json:"durationSeconds"`
	UpstreamDurationSeconds        float64 `json:"upstreamDurationSeconds"`
	LocalProcessingDurationSeconds float64 `json:"localProcessingDurationSeconds"`
	CreatedAt                      string  `json:"createdAt"`
	UpdatedAt                      string  `json:"updatedAt"`
}

// AiCallLogService 负责调用日志的写入与管理端查询。
type AiCallLogService struct {
	db *gorm.DB
}

func NewAiCallLogService(db *gorm.DB) *AiCallLogService {
	return &AiCallLogService{db: db}
}

// RecordInput 是写入一条调用日志的入参。
type RecordAiCallInput struct {
	ID                             string
	UserID                         string
	Kind                           string
	Model                          string
	APIPath                        string
	Status                         string
	Reason                         string
	RequestParams                  any
	ResponseResult                 any
	ErrorMessage                   string
	DurationSeconds                float64
	UpstreamDurationSeconds        float64
	LocalProcessingDurationSeconds float64
	// CreatedAt 为空时由数据库填当前时间；文件任务日志要用任务自身的创建时间。
	CreatedAt *time.Time
}

// Record 写入一条调用日志，重复 id 时忽略，保证重试幂等。
func (s *AiCallLogService) Record(input RecordAiCallInput) error {
	kind := input.Kind
	if !aiCallKinds[kind] {
		kind = "other"
	}
	status := input.Status
	if !aiCallStatuses[status] {
		status = "success"
	}
	requestParams, err := clampAiCallJSON(input.RequestParams)
	if err != nil {
		return err
	}
	responseResult, err := clampAiCallJSON(input.ResponseResult)
	if err != nil {
		return err
	}

	var errorMessage any
	if strings.TrimSpace(input.ErrorMessage) != "" {
		message := input.ErrorMessage
		if len(message) > 1000 {
			// 按字符截断，避免把多字节字符切成半个。
			errorMessage = truncateRunes(message, 1000)
		} else {
			errorMessage = message
		}
	}

	// 调用方可以指定固定 ID 来保证幂等（例如文件任务记录），未指定时才生成新 ID。
	logID := input.ID
	if strings.TrimSpace(logID) == "" {
		logID = newID()
	}

	return s.db.Exec(`
		INSERT INTO ai_call_logs (id, user_id, kind, model, api_path, status, reason, request_params, response_result, error_message, duration_seconds, upstream_duration_seconds, local_processing_duration_seconds, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?, ?, ?, COALESCE(?, NOW()))
		ON CONFLICT (id) DO NOTHING`,
		logID, input.UserID, kind, truncateRunes(input.Model, 200), truncateRunes(strings.TrimSpace(input.APIPath), 500), status, truncateRunes(input.Reason, 500),
		requestParams, responseResult, errorMessage,
		input.DurationSeconds, input.UpstreamDurationSeconds, input.LocalProcessingDurationSeconds,
		input.CreatedAt,
	).Error
}

// apiPathFromURL 取上游接口路径（不含域名与查询参数），用于调用日志的「API接口路径」。
func apiPathFromURL(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Path == "" {
		return ""
	}
	return parsed.Path
}

// clampAiCallJSON 把超过上限的参数替换成「截断说明 + 预览」。
func clampAiCallJSON(value any) (string, error) {
	if value == nil {
		return "null", nil
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return "null", nil
	}
	if len(raw) <= maxAiCallParamBytes {
		return string(raw), nil
	}
	payload := map[string]any{
		"truncated": true,
		"note":      "日志内容超过 2 MB，已在服务端截断",
		"bytes":     len(raw),
		"preview":   string(raw[:maxAiCallParamBytes]),
	}
	out, err := json.Marshal(payload)
	return string(out), err
}

// ListAiCallLogsInput 是管理端查询条件。
type ListAiCallLogsInput struct {
	Page     int
	PageSize int
	Kind     string
	Status   string
	Keyword  string
}

// ListAiCallLogsResult 带总数，供分页组件使用。
type ListAiCallLogsResult struct {
	Logs     []AiCallLog `json:"logs"`
	Total    int64       `json:"total"`
	Page     int         `json:"page"`
	PageSize int         `json:"pageSize"`
}

// List 分页查询调用日志，按时间倒序。
func (s *AiCallLogService) List(input ListAiCallLogsInput) (*ListAiCallLogsResult, error) {
	page := input.Page
	if page < 1 {
		page = 1
	}
	pageSize := input.PageSize
	if pageSize < 1 {
		pageSize = 20
	}
	if pageSize > 100 {
		pageSize = 100
	}

	base := func() *gorm.DB {
		// 生成任务日志的 id 就是任务 id：历史记录没有 api_path 时用任务的 target_url 推出接口路径。
		return s.db.Table("ai_call_logs AS l").
			Joins("JOIN app_users u ON u.id = l.user_id").
			Joins("LEFT JOIN generation_jobs g ON g.id = l.id")
	}
	applyFilters := func(tx *gorm.DB) *gorm.DB {
		if aiCallKinds[input.Kind] {
			tx = tx.Where("l.kind = ?", input.Kind)
		}
		if aiCallStatuses[input.Status] {
			tx = tx.Where("l.status = ?", input.Status)
		}
		if keyword := strings.TrimSpace(input.Keyword); keyword != "" {
			like := "%" + keyword + "%"
			tx = tx.Where("(l.model ILIKE ? OR u.username ILIKE ? OR l.reason ILIKE ? OR l.api_path ILIKE ? OR g.target_url ILIKE ?)", like, like, like, like, like)
		}
		return tx
	}

	var total int64
	if err := applyFilters(base()).Count(&total).Error; err != nil {
		return nil, err
	}

	type row struct {
		ID                             string
		UserID                         string
		Username                       string
		Kind                           string
		Model                          string
		APIPath                        string
		TargetURL                      string
		Status                         string
		Reason                         string
		RequestParams                  []byte
		ResponseResult                 []byte
		ErrorMessage                   *string
		DurationSeconds                float64
		UpstreamDurationSeconds        float64
		LocalProcessingDurationSeconds float64
		CreatedAt                      time.Time
		UpdatedAt                      time.Time
	}
	var rows []row
	err := applyFilters(base()).
		Select(`l.id, l.user_id, u.username, l.kind, l.model, l.api_path, COALESCE(g.target_url, '') AS target_url, l.status, l.reason,
			l.request_params, l.response_result, l.error_message,
			COALESCE(l.duration_seconds, 0) AS duration_seconds,
			COALESCE(l.upstream_duration_seconds, 0) AS upstream_duration_seconds,
			COALESCE(l.local_processing_duration_seconds, 0) AS local_processing_duration_seconds,
			l.created_at, l.updated_at`).
		Order("l.created_at DESC").
		Limit(pageSize).Offset((page - 1) * pageSize).
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}

	logs := make([]AiCallLog, 0, len(rows))
	for _, item := range rows {
		apiPath := strings.TrimSpace(item.APIPath)
		if apiPath == "" {
			apiPath = apiPathFromURL(item.TargetURL)
		}
		logs = append(logs, AiCallLog{
			ID:                             item.ID,
			UserID:                         item.UserID,
			Username:                       item.Username,
			Kind:                           item.Kind,
			Model:                          item.Model,
			APIPath:                        apiPath,
			Status:                         item.Status,
			Reason:                         item.Reason,
			RequestParams:                  decodeJSONOrNil(item.RequestParams),
			ResponseResult:                 decodeJSONOrNil(item.ResponseResult),
			ErrorMessage:                   item.ErrorMessage,
			DurationSeconds:                item.DurationSeconds,
			UpstreamDurationSeconds:        item.UpstreamDurationSeconds,
			LocalProcessingDurationSeconds: item.LocalProcessingDurationSeconds,
			CreatedAt:                      item.CreatedAt.UTC().Format(time.RFC3339Nano),
			UpdatedAt:                      item.UpdatedAt.UTC().Format(time.RFC3339Nano),
		})
	}
	return &ListAiCallLogsResult{Logs: logs, Total: total, Page: page, PageSize: pageSize}, nil
}

func decodeJSONOrNil(raw []byte) any {
	if len(raw) == 0 {
		return nil
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil
	}
	return value
}

// truncateRunes 按字符截断，保证不会切坏多字节字符。
func truncateRunes(value string, limit int) string {
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit])
}
