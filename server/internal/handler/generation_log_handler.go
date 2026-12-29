package handler

import (
	"errors"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

type GenerationLogHandler struct {
	service *service.GenerationLogService
}

func NewGenerationLogHandler(service *service.GenerationLogService) *GenerationLogHandler {
	return &GenerationLogHandler{service: service}
}

// List 返回某类生成记录。
func (h *GenerationLogHandler) List(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	logs, err := h.service.Logs(session.ID, c.Param("kind"))
	if err != nil {
		h.writeError(c, err)
		return
	}
	response.OK(c, gin.H{"logs": logs})
}

// Save 覆盖保存整份记录。
func (h *GenerationLogHandler) Save(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		Logs []any `json:"logs"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	if err := h.service.SaveLogs(session.ID, c.Param("kind"), input.Logs); err != nil {
		h.writeError(c, err)
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// Upsert 保存单条记录。
func (h *GenerationLogHandler) Upsert(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		Log  map[string]any `json:"log"`
		Base map[string]any `json:"base"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "无效记录")
		return
	}
	if err := h.service.UpsertLog(session.ID, c.Param("kind"), input.Log, input.Base); err != nil {
		h.writeError(c, err)
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// Remove 删除指定记录。
func (h *GenerationLogHandler) Remove(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		IDs []string `json:"ids"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "无效记录")
		return
	}
	if err := h.service.RemoveLogs(session.ID, c.Param("kind"), input.IDs); err != nil {
		h.writeError(c, err)
		return
	}
	response.OK(c, gin.H{"ok": true})
}

func (h *GenerationLogHandler) writeError(c *gin.Context, err error) {
	if errors.Is(err, service.ErrGenerationLogConflict) || errors.Is(err, service.ErrGenerationLogBusy) {
		response.Abort(c, 409, 409, err.Error())
		return
	}
	if errors.Is(err, service.ErrInvalidLogKind) || errors.Is(err, service.ErrInvalidLogRecord) {
		response.Abort(c, 400, 400, err.Error())
		return
	}
	response.Fail(c, 500, err.Error())
}
