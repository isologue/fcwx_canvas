package handler

import (
	"errors"
	"io"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

type PromptHandler struct {
	service *service.PromptService
}

func NewPromptHandler(service *service.PromptService) *PromptHandler {
	return &PromptHandler{service: service}
}

// List 返回用户可见的提示词列表，支持关键词、标签、来源与分类筛选。
func (h *PromptHandler) List(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	input := service.ListInput{
		Keyword:  c.Query("keyword"),
		Tags:     c.QueryArray("tag"),
		SourceID: c.Query("sourceId"),
		Category: c.Query("category"),
		Page:     atoiDefault(c.Query("page"), 1),
		PageSize: atoiDefault(c.Query("pageSize"), 20),
		Compact:  c.Query("compact") == "1",
		IsAdmin:  session.Role == "admin",
	}
	if raw := c.Query("hasImage"); raw == "1" || raw == "0" {
		hasImage := raw == "1"
		input.HasImage = &hasImage
	}
	result, err := h.service.List(input)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, result)
}

// Sources 返回启用的提示词来源，只含 id 与名称。
func (h *PromptHandler) Sources(c *gin.Context) {
	if _, ok := middleware.CurrentSession(c); !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	sources, err := h.service.Sources()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"sources": sources})
}

// PublicHomepage 返回允许公开展示的提示词封面。
func (h *PromptHandler) PublicHomepage(c *gin.Context) {
	items, err := h.service.PublicHomepage(atoiDefault(c.Query("limit"), 120))
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"items": items})
}

// PublicImage 返回公开展示的提示词封面缩略图，不返回原图。
func (h *PromptHandler) PublicImage(c *gin.Context) {
	image, err := h.service.PublicThumbnail(c.Param("id"))
	if err != nil {
		if errors.Is(err, service.ErrPromptNotFound) {
			c.String(404, "Not found")
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	c.Header("Content-Type", image.MimeType)
	c.Header("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400")
	if image.ETag != "" {
		c.Header("ETag", `"`+image.ETag+`"`)
	}
	c.Data(200, image.MimeType, image.Content)
}

// Content 输出提示词配图。
//
// 图片由 <img> 直接加载，浏览器会带上会话 Cookie，因此仍按登录态校验来源可见性。
func (h *PromptHandler) Content(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		c.String(401, "Unauthorized")
		return
	}
	var sourceIDs []string
	if session.Role != "admin" {
		sources, err := h.service.Sources()
		if err != nil {
			response.Fail(c, 500, err.Error())
			return
		}
		sourceIDs = make([]string, 0, len(sources))
		for _, item := range sources {
			sourceIDs = append(sourceIDs, item.ID)
		}
	}
	image, err := func() (*service.PromptImage, error) {
		if c.Query("thumb") == "1" {
			return h.service.Thumbnail(c.Param("id"), sourceIDs)
		}
		return h.service.Image(c.Param("id"), sourceIDs)
	}()
	if err != nil {
		if errors.Is(err, service.ErrPromptNotFound) {
			c.String(404, "Not found")
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	c.Header("Content-Type", image.MimeType)
	c.Header("Cache-Control", "private, max-age=31536000, immutable")
	if image.ETag != "" {
		c.Header("ETag", `"`+image.ETag+`"`)
	}
	c.Data(200, image.MimeType, image.Content)
}

// AdminList 返回管理端提示词列表，含图片数量与占用空间。
func (h *PromptHandler) AdminList(c *gin.Context) {
	pageSize := atoiDefault(c.Query("pageSize"), 20)
	if pageSize != 20 && pageSize != 50 && pageSize != 100 {
		pageSize = 20
	}
	result, err := h.service.ListAdmin(service.AdminListInput{
		Keyword:  c.Query("keyword"),
		SourceID: c.Query("sourceId"),
		Status:   c.Query("status"),
		Page:     atoiDefault(c.Query("page"), 1),
		PageSize: pageSize,
	})
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, result)
}

// AdminDelete 标记删除选中的提示词。
func (h *PromptHandler) AdminDelete(c *gin.Context) {
	var input struct {
		IDs []string `json:"ids"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	ids := make([]string, 0, len(input.IDs))
	seen := make(map[string]bool, len(input.IDs))
	for _, id := range input.IDs {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		response.Abort(c, 400, 400, "请选择提示词")
		return
	}
	count, err := h.service.Delete(ids)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"count": count})
}

// UploadCover 为提示词上传自定义封面。仅管理员可调用。
func (h *PromptHandler) UploadCover(c *gin.Context) {
	const maxCoverBytes = 25 << 20
	sourceID := strings.TrimSpace(c.PostForm("sourceId"))
	promptID := strings.TrimSpace(c.PostForm("promptId"))
	fileHeader, err := c.FormFile("file")
	if err != nil || sourceID == "" || promptID == "" {
		response.Abort(c, 400, 400, "请选择提示词和图片")
		return
	}
	if fileHeader.Size > maxCoverBytes {
		response.Abort(c, 400, 400, "图片不能超过 25MB")
		return
	}
	file, err := fileHeader.Open()
	if err != nil {
		response.Abort(c, 400, 400, "读取图片失败")
		return
	}
	defer file.Close()
	content, err := io.ReadAll(io.LimitReader(file, maxCoverBytes+1))
	if err != nil {
		response.Abort(c, 400, 400, "读取图片失败")
		return
	}
	if len(content) == 0 || len(content) > maxCoverBytes {
		response.Abort(c, 400, 400, "图片不能为空且不能超过 25MB")
		return
	}
	mimeType := service.ResolveImageMime(content, "")
	if !strings.HasPrefix(mimeType, "image/") {
		response.Abort(c, 400, 400, "请上传图片文件")
		return
	}
	coverURL, err := h.service.SetCover(sourceID, promptID, content, mimeType)
	if err != nil {
		if errors.Is(err, service.ErrPromptNotFound) {
			response.Abort(c, 404, 404, "提示词不存在")
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"coverUrl": coverURL})
}

func atoiDefault(raw string, fallback int) int {
	if raw == "" {
		return fallback
	}
	value, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return value
}
