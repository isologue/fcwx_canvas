package handler

import (
	"errors"
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type CreditHandler struct {
	service *service.CreditService
}

func NewCreditHandler(service *service.CreditService) *CreditHandler {
	return &CreditHandler{service: service}
}

// Balance 返回当前用户余额，前端在生成前用它判断是否够扣。
func (h *CreditHandler) Balance(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	balance, err := h.service.Balance(session.ID)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"balance": balance})
}

// History 返回点数流水。
func (h *CreditHandler) History(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	limit, _ := strconv.Atoi(c.Query("limit"))
	views, err := h.service.History(session.ID, limit)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"transactions": views})
}

type chargeInput struct {
	ChannelID string `json:"channelId"`
	ModelName string `json:"modelName"`
	ModelID   string `json:"modelId"`
	Reason    string `json:"reason"`
}

// Charge 在生成前扣除点数。管理员不扣点，方便自查后台。
func (h *CreditHandler) Charge(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	var input chargeInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}

	cost, err := h.service.ModelCost(input.ChannelID, input.ModelName)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}

	// 管理员免费，避免自己测一次就扣一次。
	if session.Role == "admin" {
		response.OK(c, service.ChargeResult{Cost: cost, Skipped: true})
		return
	}

	result, err := h.service.Charge(session.ID, input.ChannelID, input.ModelName, cost, defaultReason(input.Reason))
	if err != nil {
		if errors.Is(err, service.ErrInsufficientCredit) {
			// 余额不足用真实 402，前端可直接据此弹出充值引导。
			response.Abort(c, 402, 402, err.Error())
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, result)
}

type refundInput struct {
	Cost   int64  `json:"cost"`
	Reason string `json:"reason"`
}

// Refund 在生成失败后退回点数。
func (h *CreditHandler) Refund(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	var input refundInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	if session.Role == "admin" {
		response.OK(c, gin.H{"ok": true})
		return
	}
	if err := h.service.Refund(session.ID, input.Cost, defaultReason(input.Reason)); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

func defaultReason(value string) string {
	if value == "" {
		return "模型调用"
	}
	return value
}