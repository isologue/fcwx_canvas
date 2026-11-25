package handler

import (
	"net/url"
	"regexp"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type ResourceAdminHandler struct {
	service *service.ResourceAdminService
	storage *service.StorageService
}

func NewResourceAdminHandler(service *service.ResourceAdminService, storage *service.StorageService) *ResourceAdminHandler {
	return &ResourceAdminHandler{service: service, storage: storage}
}

// List 返回全站素材列表与分类统计。
func (h *ResourceAdminHandler) List(c *gin.Context) {
	result, err := h.service.ListAdmin(service.ListAdminResourcesInput{
		Page:     atoiDefault(c.Query("page"), 1),
		PageSize: atoiDefault(c.Query("pageSize"), 20),
		Kind:     strings.TrimSpace(c.Query("kind")),
		Saved:    strings.TrimSpace(c.Query("saved")),
		Keyword:  strings.TrimSpace(c.Query("keyword")),
		UserID:   strings.TrimSpace(c.Query("userId")),
		Source:   strings.TrimSpace(c.Query("source")),
		From:     strings.TrimSpace(c.Query("from")),
		To:       strings.TrimSpace(c.Query("to")),
	})
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, result)
}

// Delete 批量删除素材。
func (h *ResourceAdminHandler) Delete(c *gin.Context) {
	var input struct {
		Resources []service.AdminResourceRef `json:"resources"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	items := make([]service.AdminResourceRef, 0, len(input.Resources))
	for _, item := range input.Resources {
		if strings.TrimSpace(item.UserID) == "" || strings.TrimSpace(item.ResourceID) == "" {
			continue
		}
		items = append(items, item)
	}
	if len(items) == 0 {
		response.Abort(c, 400, 400, "请选择资源")
		return
	}
	result, err := h.service.DeleteAdmin(items)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, result)
}

// Clear 清空全部素材，需要输入确认文本才能执行。
func (h *ResourceAdminHandler) Clear(c *gin.Context) {
	var input struct {
		Confirm string `json:"confirm"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || input.Confirm != "清空全部资源" {
		response.Abort(c, 400, 400, "请输入“清空全部资源”确认")
		return
	}
	result, err := h.service.ClearAdmin()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, result)
}

// Cleanup 立即执行一次素材清理。
func (h *ResourceAdminHandler) Cleanup(c *gin.Context) {
	result, err := h.service.Cleanup(true)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, result)
}

// ReadSettings 读取素材保留策略。
func (h *ResourceAdminHandler) ReadSettings(c *gin.Context) {
	settings, err := h.service.ReadRetentionSettings()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"settings": settings})
}

// WriteSettings 保存素材保留策略。
func (h *ResourceAdminHandler) WriteSettings(c *gin.Context) {
	var input struct {
		ImageDays int64 `json:"imageDays"`
		VideoDays int64 `json:"videoDays"`
		AudioDays int64 `json:"audioDays"`
		TextDays  int64 `json:"textDays"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	settings, err := h.service.WriteRetentionSettings(input.ImageDays, input.VideoDays, input.AudioDays, input.TextDays)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"settings": settings})
}

// Content 输出单条素材的正文。
//
// 文本资源直接返回纯文本；媒体资源走文件表，支持下载与 Range（由 storage 层处理）。
func (h *ResourceAdminHandler) Content(c *gin.Context) {
	userID := strings.TrimSpace(c.Query("userId"))
	resourceID := c.Param("id")
	if userID == "" || resourceID == "" {
		c.String(400, "Bad Request")
		return
	}
	resource, err := h.service.Find(userID, resourceID)
	if err != nil {
		c.String(404, "Not Found")
		return
	}

	disposition := ""
	if c.Query("download") == "1" {
		disposition = "attachment; filename*=UTF-8''" + url.PathEscape(downloadName(resource.Title, resource.MimeType))
	}

	if resource.Kind == "text" {
		c.Header("Content-Type", "text/plain; charset=utf-8")
		c.Header("Cache-Control", "private, no-store")
		if disposition != "" {
			c.Header("Content-Disposition", disposition)
		}
		c.String(200, resource.TextContent)
		return
	}

	if resource.StorageKey == "" {
		c.String(404, "Not Found")
		return
	}
	file, err := h.storage.Read(userID, resource.StorageKey, 0, 0)
	if err != nil {
		c.String(404, "Not Found")
		return
	}
	mimeType := service.ResolveImageMime(file.Content, file.MimeType)
	c.Header("Content-Type", mimeType)
	c.Header("Cache-Control", "private, no-store")
	c.Header("Accept-Ranges", "bytes")
	if disposition != "" {
		c.Header("Content-Disposition", disposition)
	}
	c.Data(200, mimeType, file.Content)
}

var fileExtensionPattern = regexp.MustCompile(`\.[a-z0-9]{2,5}$`)

// downloadName 保证下载文件名带扩展名，避免浏览器存成无后缀文件。
func downloadName(title, mimeType string) string {
	name := title
	if name == "" {
		name = "resource"
	}
	if fileExtensionPattern.MatchString(name) {
		return name
	}
	switch {
	case strings.Contains(mimeType, "png"):
		return name + ".png"
	case strings.Contains(mimeType, "jpeg"):
		return name + ".jpg"
	case strings.Contains(mimeType, "webp"):
		return name + ".webp"
	case strings.Contains(mimeType, "gif"):
		return name + ".gif"
	case strings.Contains(mimeType, "webm"):
		return name + ".webm"
	case strings.Contains(mimeType, "wav"):
		return name + ".wav"
	case strings.Contains(mimeType, "ogg"):
		return name + ".ogg"
	case strings.Contains(mimeType, "mpeg"):
		return name + ".mp3"
	case strings.HasPrefix(mimeType, "audio/mp4"):
		return name + ".m4a"
	case strings.HasPrefix(mimeType, "video/"):
		return name + ".mp4"
	}
	return name + ".bin"
}