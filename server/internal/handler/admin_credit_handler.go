package handler

import (
	"errors"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type AdminCreditHandler struct {
	service *service.CreditService
}

func NewAdminCreditHandler(service *service.CreditService) *AdminCreditHandler {
	return &AdminCreditHandler{service: service}
}

type adjustInput struct {
	UserID string  `json:"userId"`
	Amount float64 `json:"amount"`
	Reason string  `json:"reason"`
}

// Adjust 由管理员给用户增减点数，流水记为 admin_adjust。
func (h *AdminCreditHandler) Adjust(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	var input adjustInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}
	if input.UserID == "" {
		response.Fail(c, 400, "缺少用户")
		return
	}

	cents, err := service.CreditsToCents(input.Amount)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	balance, err := h.service.Adjust(input.UserID, cents, defaultReason(input.Reason), session.ID)
	if err != nil {
		if errors.Is(err, service.ErrInsufficientCredit) {
			response.Fail(c, 400, "调整后余额不能为负")
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"balance": service.CentsToCredits(balance)})
}

// History 查看指定用户的点数流水。
func (h *AdminCreditHandler) History(c *gin.Context) {
	userID := c.Param("userId")
	views, err := h.service.History(userID, 100)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"transactions": views})
}

func defaultReason(value string) string {
	if value == "" {
		return "管理员调整"
	}
	return value
}
