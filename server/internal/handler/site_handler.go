package handler

import (
	"github.com/gin-gonic/gin"
	"io"
	"net/http"

	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

type SiteHandler struct {
	service *service.SiteService
}

func NewSiteHandler(site *service.SiteService) *SiteHandler {
	return &SiteHandler{service: site}
}

// Public 返回站点外观配置，访客可见。
func (h *SiteHandler) Public(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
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

func (h *SiteHandler) SaveTheme(c *gin.Context) {
	var input struct {
		ThemeID string `json:"themeId"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	settings, err := h.service.WriteTheme(input.ThemeID)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, settings)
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

// UploadBackground 接收图片本体，限制整个请求体；不接受外链或可执行格式。
func (h *SiteHandler) UploadBackground(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, service.MaxSiteBackgroundBytes)
	content, err := io.ReadAll(c.Request.Body)
	if err != nil {
		response.Fail(c, 400, "背景图片大小不能超过 8 MB")
		return
	}
	settings, err := h.service.WriteBackground(c.Param("theme"), content)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, settings)
}

func (h *SiteHandler) DeleteBackground(c *gin.Context) {
	settings, err := h.service.DeleteBackground(c.Param("theme"))
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, settings)
}

func (h *SiteHandler) Background(c *gin.Context) {
	file, err := h.service.Background(c.Param("theme"), c.Param("digest"))
	if err != nil {
		c.String(404, "Not Found")
		return
	}
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Cache-Control", "public, max-age=3600")
	c.Data(200, file.MimeType, file.Content)
}
