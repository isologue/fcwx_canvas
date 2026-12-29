package handler

import (
	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

type UserModelHandler struct {
	service *service.UserModelService
}

func NewUserModelHandler(service *service.UserModelService) *UserModelHandler {
	return &UserModelHandler{service: service}
}

// AdminList 返回分组 + 模型 + 候选渠道模型。
func (h *UserModelHandler) AdminList(c *gin.Context) {
	groups, err := h.service.ListAdmin()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"groups": groups})
}

// PublicList 给用户端：只返回启用的分组和模型。
func (h *UserModelHandler) PublicList(c *gin.Context) {
	groups, err := h.service.ListPublic()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"groups": groups})
}

// Resolve 返回某个用户模型按顺序可用的渠道模型，前端据此做失败重试。
func (h *UserModelHandler) Resolve(c *gin.Context) {
	candidates, err := h.service.ResolveCandidates(c.Param("id"), c.Query("capability"))
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"candidates": candidates})
}

func (h *UserModelHandler) SaveGroup(c *gin.Context) {
	var input service.UserModelGroupInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	id, err := h.service.SaveGroup(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"id": id})
}

func (h *UserModelHandler) DeleteGroup(c *gin.Context) {
	if err := h.service.DeleteGroup(c.Param("id")); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

func (h *UserModelHandler) SaveModel(c *gin.Context) {
	var input service.UserModelInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	id, err := h.service.SaveModel(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"id": id})
}

// SaveBatch 批量创建用户模型：每条模型自动带上候选渠道模型。
func (h *UserModelHandler) SaveBatch(c *gin.Context) {
	var input service.UserModelBatchInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	created, err := h.service.SaveBatch(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"created": created})
}
func (h *UserModelHandler) DeleteModel(c *gin.Context) {
	if err := h.service.DeleteModel(c.Param("id")); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

func (h *UserModelHandler) SetCandidates(c *gin.Context) {
	var input struct {
		ChannelModelIDs []string `json:"channelModelIds"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	if err := h.service.SetCandidates(c.Param("id"), input.ChannelModelIDs); err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}
