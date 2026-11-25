package handler

import (
	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type SiteHandler struct {
	service *service.SiteService
}

func NewSiteHandler(site *service.SiteService) *SiteHandler {
	return &SiteHandler{service: site}
}

// Public 返回站点外观配置，访客可见。
func (h *SiteHandler) Public(c *gin.Context) {
	settings, err := h.service.Read()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, settings)
}

// Logo 返回站点 Logo 图片，访客可见。
func (h *SiteHandler) Logo(c *gin.Context) {
	file, err := h.service.Logo(c.Param("key"))
	if err != nil {
		c.String(404, "Not Found")
		return
	}
	mimeType := service.ResolveImageMime(file.Content, file.MimeType)
	c.Header("Content-Type", mimeType)
	c.Header("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400")
	c.Data(200, mimeType, file.Content)
}

func (h *SiteHandler) Save(c *gin.Context) {
	var input service.SiteSettings
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	settings, err := h.service.Write(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, settings)
}