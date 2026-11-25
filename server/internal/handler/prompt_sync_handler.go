package handler

import (
	"errors"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type PromptSyncHandler struct {
	service *service.PromptSyncService
}

func NewPromptSyncHandler(service *service.PromptSyncService) *PromptSyncHandler {
	return &PromptSyncHandler{service: service}
}

// SyncSource 同步单个来源。
func (h *PromptSyncHandler) SyncSource(c *gin.Context) {
	result, err := h.service.SyncSource(c.Param("id"))
	if err != nil {
		if errors.Is(err, service.ErrPromptSourceNotFound) {
			response.Abort(c, 404, 404, err.Error())
			return
		}
		response.Fail(c, 502, err.Error())
		return
	}
	response.OK(c, result)
}

// SyncAll 同步全部已启用来源。
func (h *PromptSyncHandler) SyncAll(c *gin.Context) {
	summary, err := h.service.SyncAll()
	if err != nil {
		response.Fail(c, 502, err.Error())
		return
	}
	response.OK(c, summary)
}

// SyncDue 同步到期的来源。
func (h *PromptSyncHandler) SyncDue(c *gin.Context) {
	summary, err := h.service.SyncDue()
	if err != nil {
		response.Fail(c, 502, err.Error())
		return
	}
	response.OK(c, summary)
}