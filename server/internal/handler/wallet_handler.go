package handler

import (
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type WalletHandler struct {
	service *service.WalletService
}

func NewWalletHandler(service *service.WalletService) *WalletHandler {
	return &WalletHandler{service: service}
}

// Summary 返回平台点数与 MOAI 绑定状态。
func (h *WalletHandler) Summary(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	summary, err := h.service.Summary(session.ID)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, summary)
}

// Bind 用访问令牌绑定 MOAI 账号（不创建 API Key，等用到分组时再懒创建）。
func (h *WalletHandler) Bind(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	var input struct {
		AccessToken string `json:"accessToken"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	summary, err := h.service.Bind(session.ID, input.AccessToken)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, summary)
}

// Refresh 重新同步 MOAI 余额与分组。
func (h *WalletHandler) Refresh(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	summary, err := h.service.Refresh(session.ID)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, summary)
}

// Usage 返回 MOAI 账号最近的调用日志，供钱包展示 BYOK 用量。
func (h *WalletHandler) Usage(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	page, _ := strconv.Atoi(c.DefaultQuery("page", "0"))
	size, _ := strconv.Atoi(c.DefaultQuery("size", "20"))
	start, _ := strconv.ParseInt(c.DefaultQuery("start", "0"), 10, 64)
	end, _ := strconv.ParseInt(c.DefaultQuery("end", "0"), 10, 64)
	logs, total, err := h.service.Usage(session.ID, page, size, start, end)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"logs": logs, "total": total, "page": page, "size": size})
}

// Unbind 解绑 MOAI 账号，并删除我们创建过的 API Key。
func (h *WalletHandler) Unbind(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	if err := h.service.Unbind(session.ID); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"unbound": true})
}

// RelaySettings 返回当前中转站配置（管理员配置用）。
func (h *WalletHandler) RelaySettings(c *gin.Context) {
	response.OK(c, h.service.RelaySettings())
}

// SaveRelaySettings 保存中转站配置，保存后立即生效。
func (h *WalletHandler) SaveRelaySettings(c *gin.Context) {
	var input service.RelaySettings
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求参数格式错误")
		return
	}
	settings, err := h.service.SaveRelaySettings(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, settings)
}

// RelayGroups 给后台下拉提供 MOAI 分组名称（来源是公开的 pricing 接口）。
func (h *WalletHandler) RelayGroups(c *gin.Context) {
	groups, err := h.service.RelayGroups()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"groups": groups})
}
