package handler

import (
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type ShowcaseHandler struct {
	service *service.ShowcaseService
}

func NewShowcaseHandler(showcase *service.ShowcaseService) *ShowcaseHandler {
	return &ShowcaseHandler{service: showcase}
}

// Public 返回首页展示用的作品，无需登录。
func (h *ShowcaseHandler) Public(c *gin.Context) {
	items, err := h.service.ListPublic()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"items": items})
}

// Image 返回首页作品图片，无需登录。
func (h *ShowcaseHandler) Image(c *gin.Context) {
	file, err := h.service.Image(c.Param("key"))
	if err != nil {
		c.String(404, "Not Found")
		return
	}
	mimeType := file.MimeType
	if !strings.HasPrefix(mimeType, "video/") {
		mimeType = service.ResolveImageMime(file.Content, file.MimeType)
	}
	c.Header("Content-Type", mimeType)
	if strings.HasPrefix(mimeType, "video/") {
		c.Header("Accept-Ranges", "bytes")
	}
	c.Header("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800")
	c.Data(200, mimeType, file.Content)
}

func (h *ShowcaseHandler) AdminList(c *gin.Context) {
	items, err := h.service.ListAdmin()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"items": items})
}

func (h *ShowcaseHandler) Save(c *gin.Context) {
	var input service.ShowcaseInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	item, err := h.service.Save(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"item": item})
}

func (h *ShowcaseHandler) Delete(c *gin.Context) {
	if err := h.service.Delete(c.Param("id")); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

func (h *ShowcaseHandler) Reorder(c *gin.Context) {
	var input struct {
		IDs []string `json:"ids"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	if err := h.service.Reorder(input.IDs); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}