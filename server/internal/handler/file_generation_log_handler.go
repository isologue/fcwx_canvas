package handler

import (
	"errors"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

type FileGenerationLogHandler struct {
	service *service.FileGenerationLogService
}

func NewFileGenerationLogHandler(service *service.FileGenerationLogService) *FileGenerationLogHandler {
	return &FileGenerationLogHandler{service: service}
}

// List 返回用户全部文件任务记录。
func (h *FileGenerationLogHandler) List(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	logs, err := h.service.FileLogs(session.ID)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"logs": logs})
}

// Save 保存一条文件任务记录。
func (h *FileGenerationLogHandler) Save(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		Log map[string]any `json:"log"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "无效文件任务记录")
		return
	}
	if err := h.service.SaveFileLog(session.ID, input.Log); err != nil {
		if errors.Is(err, service.ErrInvalidFileLog) {
			response.Abort(c, 400, 400, err.Error())
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// Remove 删除指定文件任务记录。
func (h *FileGenerationLogHandler) Remove(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		IDs []string `json:"ids"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "无效文件任务记录")
		return
	}
	if err := h.service.RemoveFileLogs(session.ID, input.IDs); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// StoreResources 把任务产物（主文件与素材 ZIP）转存到本站存储。
func (h *FileGenerationLogHandler) StoreResources(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		LogID string `json:"logId"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || input.LogID == "" {
		response.Abort(c, 400, 400, "无效文件任务记录")
		return
	}
	log, err := h.service.StoreFileResources(c.Request.Context(), session.ID, input.LogID)
	if err != nil {
		response.Abort(c, 502, 502, err.Error())
		return
	}
	if log == nil {
		response.Abort(c, 404, 404, "文件任务记录不存在")
		return
	}
	response.OK(c, gin.H{"log": log})
}

// StoreResourcesByURLs 直接按产物地址转存（快速创作没有服务端文件任务记录时用）。
func (h *FileGenerationLogHandler) StoreResourcesByURLs(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		TaskID     string `json:"taskId"`
		Kind       string `json:"kind"`
		PrimaryURL string `json:"primaryUrl"`
		ZipURL     string `json:"zipUrl"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || input.TaskID == "" {
		response.Abort(c, 400, 400, "无效的文件任务参数")
		return
	}
	files, err := h.service.StoreFileResourcesFromURLs(c.Request.Context(), session.ID, input.TaskID, input.Kind, input.PrimaryURL, input.ZipURL)
	if err != nil {
		response.Abort(c, 502, 502, err.Error())
		return
	}
	response.OK(c, gin.H{"files": files})
}
