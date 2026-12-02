package handler

import (
	"errors"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/model"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

type PromptSourceAdminHandler struct {
	service *service.PromptSourceAdminService
}

func NewPromptSourceAdminHandler(service *service.PromptSourceAdminService) *PromptSourceAdminHandler {
	return &PromptSourceAdminHandler{service: service}
}

// Read 返回完整来源配置（来源、同步间隔、各来源状态）。
func (h *PromptSourceAdminHandler) Read(c *gin.Context) {
	settings, err := h.service.Settings()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, settings)
}

// Save 新增或更新一个来源。
func (h *PromptSourceAdminHandler) Save(c *gin.Context) {
	var input struct {
		Source model.PromptSource `json:"source"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	saved, err := h.service.SaveSource(input.Source)
	if err != nil {
		h.writeSourceError(c, err)
		return
	}
	response.OK(c, gin.H{"source": saved})
}

// Replace 整体导入来源配置。
func (h *PromptSourceAdminHandler) Replace(c *gin.Context) {
	var input struct {
		Settings struct {
			Sources  []model.PromptSource       `json:"sources"`
			Schedule model.PromptSourceSchedule `json:"schedule"`
		} `json:"settings"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || input.Settings.Sources == nil {
		response.Abort(c, 400, 400, "提示词来源配置不完整")
		return
	}
	settings, err := h.service.Replace(input.Settings.Sources, input.Settings.Schedule)
	if err != nil {
		h.writeSourceError(c, err)
		return
	}
	response.OK(c, settings)
}

// Update 切换启用状态或调整同步间隔。
func (h *PromptSourceAdminHandler) Update(c *gin.Context) {
	var input struct {
		ID              string `json:"id"`
		Enabled         *bool  `json:"enabled"`
		PublicHomepage  *bool  `json:"publicHomepage"`
		IntervalMinutes *int   `json:"intervalMinutes"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "参数不完整")
		return
	}
	if input.IntervalMinutes != nil {
		settings, err := h.service.UpdateSchedule(*input.IntervalMinutes)
		if err != nil {
			h.writeSourceError(c, err)
			return
		}
		response.OK(c, settings)
		return
	}
	if input.PublicHomepage != nil {
		settings, err := h.service.UpdatePublicHomepage(*input.PublicHomepage)
		if err != nil {
			h.writeSourceError(c, err)
			return
		}
		response.OK(c, settings)
		return
	}
	if input.ID == "" || input.Enabled == nil {
		response.Abort(c, 400, 400, "参数不完整")
		return
	}
	settings, err := h.service.UpdateEnabled(input.ID, *input.Enabled)
	if err != nil {
		h.writeSourceError(c, err)
		return
	}
	response.OK(c, settings)
}

// Delete 删除来源及其全部提示词资源。
func (h *PromptSourceAdminHandler) Delete(c *gin.Context) {
	if err := h.service.Delete(c.Param("id")); err != nil {
		h.writeSourceError(c, err)
		return
	}
	response.OK(c, gin.H{"ok": true})
}

func (h *PromptSourceAdminHandler) writeSourceError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, service.ErrPromptSourceNotFound):
		response.Abort(c, 404, 404, err.Error())
	case errors.Is(err, service.ErrPromptSourceName),
		errors.Is(err, service.ErrPromptSourceURL),
		errors.Is(err, service.ErrPromptSourceHomepage):
		response.Abort(c, 400, 400, err.Error())
	default:
		response.Fail(c, 500, err.Error())
	}
}
