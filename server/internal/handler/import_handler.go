package handler

import (
	"errors"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

type ImportHandler struct {
	service *service.ImportService
}

func NewImportHandler(service *service.ImportService) *ImportHandler {
	return &ImportHandler{service: service}
}

// ImportImage 转存远端图片。
func (h *ImportHandler) ImportImage(c *gin.Context) { h.importMedia(c, "image") }

// ImportVideo 转存远端视频。
func (h *ImportHandler) ImportVideo(c *gin.Context) { h.importMedia(c, "video") }

// ImportAudio 转存远端音频。
func (h *ImportHandler) ImportAudio(c *gin.Context) { h.importMedia(c, "audio") }

func (h *ImportHandler) importMedia(c *gin.Context, kind string) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		URL        string         `json:"url"`
		Title      string         `json:"title"`
		Source     string         `json:"source"`
		Metadata   map[string]any `json:"metadata"`
		StorageKey string         `json:"storageKey"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	result, err := h.service.Import(c.Request.Context(), service.ImportInput{
		UserID:     session.ID,
		URL:        input.URL,
		Title:      input.Title,
		Source:     input.Source,
		Metadata:   input.Metadata,
		Kind:       kind,
		StorageKey: input.StorageKey,
	})
	if err != nil {
		// 下载失败要保留原始状态码，前端据此区分「地址不对」和「上游挂了」。
		var mediaErr *service.RemoteMediaError
		if errors.As(err, &mediaErr) {
			response.Abort(c, mediaErr.Status, mediaErr.Status, mediaErr.Message)
			return
		}
		response.Abort(c, 502, 502, err.Error())
		return
	}
	response.OK(c, result)
}
