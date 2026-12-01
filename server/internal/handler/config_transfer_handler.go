package handler

import (
	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

// ConfigTransferHandler 处理管理后台的渠道配置 / 用户模型导入导出。
type ConfigTransferHandler struct {
	service *service.ConfigTransferService
}

func NewConfigTransferHandler(service *service.ConfigTransferService) *ConfigTransferHandler {
	return &ConfigTransferHandler{service: service}
}

func (h *ConfigTransferHandler) ExportChannels(c *gin.Context) {
	data, err := h.service.ExportChannels()
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, data)
}

func (h *ConfigTransferHandler) ImportChannels(c *gin.Context) {
	var input service.ChannelsImport
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	result, err := h.service.ImportChannels(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, result)
}

func (h *ConfigTransferHandler) ExportUserModels(c *gin.Context) {
	data, err := h.service.ExportUserModels()
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, data)
}

func (h *ConfigTransferHandler) ImportUserModels(c *gin.Context) {
	var input service.UserModelsImport
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	result, err := h.service.ImportUserModels(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, result)
}
