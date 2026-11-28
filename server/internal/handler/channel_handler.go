package handler

import (
	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type ChannelHandler struct {
	service *service.ChannelService
}

func NewChannelHandler(service *service.ChannelService) *ChannelHandler {
	return &ChannelHandler{service: service}
}

// PublicList 给用户端：只返回启用渠道下的启用模型，不含任何密钥信息。
func (h *ChannelHandler) PublicList(c *gin.Context) {
	channels, err := h.service.ListForUser()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"channels": channels})
}

// AdminList 给管理后台：含停用项，仍不下发密钥明文。
func (h *ChannelHandler) AdminList(c *gin.Context) {
	channels, err := h.service.ListForAdmin()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"channels": channels})
}

func (h *ChannelHandler) Save(c *gin.Context) {
	var input service.ChannelInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	saved, err := h.service.Save(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, saved)
}

func (h *ChannelHandler) Delete(c *gin.Context) {
	if err := h.service.Delete(c.Param("id")); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

func (h *ChannelHandler) SaveModel(c *gin.Context) {
	var input service.ModelInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	if err := h.service.SaveModel(input); err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// SaveCredential 新增/修改渠道下的一把密钥（含协议与图片格式配置）。
func (h *ChannelHandler) SaveCredential(c *gin.Context) {
	var input service.CredentialInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	saved, err := h.service.SaveCredential(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, saved)
}

func (h *ChannelHandler) DeleteCredential(c *gin.Context) {
	if err := h.service.DeleteCredential(c.Param("id")); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// FetchModels 用某把密钥拉取上游模型列表，供后台添加模型时挑选。
func (h *ChannelHandler) FetchModels(c *gin.Context) {
	models, err := h.service.FetchModels(c.Param("id"))
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"models": models})
}

func (h *ChannelHandler) DeleteModel(c *gin.Context) {
	if err := h.service.DeleteModel(c.Param("id")); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}