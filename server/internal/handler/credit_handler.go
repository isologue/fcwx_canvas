package handler

import (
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
	response.OK(c, gin.H{"balance": service.CentsToCredits(balance)})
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
