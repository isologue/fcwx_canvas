package handler

import (
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

type AiCallLogHandler struct {
	service *service.AiCallLogService
}

func NewAiCallLogHandler(service *service.AiCallLogService) *AiCallLogHandler {
	return &AiCallLogHandler{service: service}
}

// Record 记录一次 AI 调用，供用户端上报。
func (h *AiCallLogHandler) Record(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		Kind                           string  `json:"kind"`
		Model                          string  `json:"model"`
		APIPath                        string  `json:"apiPath"`
		Status                         string  `json:"status"`
		Reason                         string  `json:"reason"`
		DurationSeconds                float64 `json:"durationSeconds"`
		UpstreamDurationSeconds        float64 `json:"upstreamDurationSeconds"`
		LocalProcessingDurationSeconds float64 `json:"localProcessingDurationSeconds"`
		RequestParams                  any     `json:"requestParams"`
		ResponseResult                 any     `json:"responseResult"`
		ErrorMessage                   string  `json:"errorMessage"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求体为空")
		return
	}
	if err := h.service.Record(service.RecordAiCallInput{
		UserID:                         session.ID,
		Kind:                           input.Kind,
		Model:                          input.Model,
		APIPath:                        input.APIPath,
		Status:                         input.Status,
		Reason:                         input.Reason,
		RequestParams:                  input.RequestParams,
		ResponseResult:                 input.ResponseResult,
		ErrorMessage:                   input.ErrorMessage,
		DurationSeconds:                normalizeDuration(input.DurationSeconds),
		UpstreamDurationSeconds:        normalizeDuration(input.UpstreamDurationSeconds),
		LocalProcessingDurationSeconds: normalizeDuration(input.LocalProcessingDurationSeconds),
	}); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// AdminList 分页查询全部调用日志。
func (h *AiCallLogHandler) AdminList(c *gin.Context) {
	result, err := h.service.List(service.ListAiCallLogsInput{
		Page:     atoiDefault(c.Query("page"), 1),
		PageSize: atoiDefault(c.Query("pageSize"), 20),
		Kind:     strings.TrimSpace(c.Query("kind")),
		Status:   strings.TrimSpace(c.Query("status")),
		Keyword:  strings.TrimSpace(c.Query("keyword")),
	})
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, result)
}

// normalizeDuration 把秒级耗时统一到毫秒精度，并丢弃异常值。
func normalizeDuration(value float64) float64 {
	if value < 0 {
		return 0
	}
	return float64(int64(value*1000+0.5)) / 1000
}
