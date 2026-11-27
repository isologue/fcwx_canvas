package handler

import (
	"errors"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type ProjectHandler struct {
	service *service.ProjectService
}

func NewProjectHandler(service *service.ProjectService) *ProjectHandler {
	return &ProjectHandler{service: service}
}

// List 返回当前用户的画布列表。
func (h *ProjectHandler) List(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	projects, err := h.service.List(session.ID)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	// 前端约定 data.projects，不能直接把数组当 data 下发。
	response.OK(c, gin.H{"projects": projects})
}

// Get 读取单个画布的完整数据。
func (h *ProjectHandler) Get(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	project, err := h.service.Get(session.ID, c.Param("id"))
	if err != nil {
		if errors.Is(err, service.ErrProjectNotFound) {
			response.Abort(c, 404, 404, err.Error())
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"project": project})
}

// createInput 兼容前端既有的 { project: {...} } 包裹格式。
type createInput struct {
	Project service.ProjectPayload `json:"project"`
}

func (h *ProjectHandler) Create(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}

	var input createInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	if input.Project.ID == "" {
		response.Fail(c, 400, "缺少画布 ID")
		return
	}

	if _, err := h.service.Save(session.ID, input.Project); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	// 前端创建后要用完整项目数据，因此回读一次而不是只返回摘要。
	project, err := h.service.Get(session.ID, input.Project.ID)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"project": project})
}

// Update 覆盖保存画布，与 Create 同语义。
func (h *ProjectHandler) Update(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}

	/*
	 * 前端保存画布时发的是 { project: {...} } 包裹结构（和 POST 一致）。
	 * 这里必须兼容这种包裹，否则绑定出来的 payload 全是零值，
	 * 会把整张画布覆盖成空节点（曾导致刷新后节点全丢）。
	 * 同时保留直接传项目结构的旧格式。
	 */
	var wrapped createInput
	if err := c.ShouldBindJSON(&wrapped); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	payload := wrapped.Project
	if payload.ID == "" && payload.Title == "" && payload.Nodes == nil {
		response.Fail(c, 400, "缺少画布数据")
		return
	}
	// 以路径参数为准，防止请求体里的 id 与 URL 不一致。
	payload.ID = c.Param("id")

	if _, err := h.service.Save(session.ID, payload); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	project, err := h.service.Get(session.ID, payload.ID)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"project": project})
}

func (h *ProjectHandler) Delete(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	if err := h.service.Delete(session.ID, c.Param("id")); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// DeleteMany 批量删除画布，前端列表页多选删除走这里。
func (h *ProjectHandler) DeleteMany(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		IDs []string `json:"ids"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	ids := make([]string, 0, len(input.IDs))
	for _, id := range input.IDs {
		if id = strings.TrimSpace(id); id != "" {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		response.Fail(c, 400, "请选择画布")
		return
	}
	if err := h.service.DeleteMany(session.ID, ids); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// Patch 只改画布标题，不改内容。
func (h *ProjectHandler) Patch(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		Title string `json:"title"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	summary, err := h.service.Rename(session.ID, c.Param("id"), input.Title)
	if err != nil {
		if errors.Is(err, service.ErrProjectNotFound) {
			response.Abort(c, 404, 404, err.Error())
			return
		}
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"project": summary})
}