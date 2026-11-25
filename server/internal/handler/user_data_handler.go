package handler

import (
	"errors"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type UserDataHandler struct {
	service *service.UserDataService
}

func NewUserDataHandler(service *service.UserDataService) *UserDataHandler {
	return &UserDataHandler{service: service}
}

// Assets 返回用户素材库。
func (h *UserDataHandler) Assets(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	assets, err := h.service.Assets(session.ID)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"assets": assets})
}

// SaveAssets 覆盖保存素材库。
func (h *UserDataHandler) SaveAssets(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		Assets []any `json:"assets"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	if err := h.service.SaveAssets(session.ID, input.Assets); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// RegisterText 登记一条文本资源。
//
// 文本资源只存正文与元信息，不写 user_files，因此单独开一个入口。
func (h *UserDataHandler) RegisterText(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		Title    string         `json:"title"`
		Content  string         `json:"content"`
		Source   string         `json:"source"`
		Metadata map[string]any `json:"metadata"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	if strings.TrimSpace(input.Content) == "" {
		response.Abort(c, 400, 400, "文本内容不能为空")
		return
	}
	resourceID, err := h.service.RegisterText(session.ID, service.RegisterTextInput{
		Title:    input.Title,
		Content:  input.Content,
		Source:   input.Source,
		Metadata: input.Metadata,
	})
	if err != nil {
		if errors.Is(err, service.ErrEmptyTextContent) {
			response.Abort(c, 400, 400, err.Error())
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"resourceId": resourceID})
}