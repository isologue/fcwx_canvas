package handler

import (
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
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

// History 返回当前用户的点数流水，支持类型、关键词、日期和分页筛选。
func (h *CreditHandler) History(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Fail(c, 401, "请先登录")
		return
	}
	filter, err := historyFilterFromQuery(c, session.ID)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	result, err := h.service.HistoryFiltered(filter)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"transactions": result.Transactions, "total": result.Total})
}

func historyFilterFromQuery(c *gin.Context, userID string) (service.HistoryFilter, error) {
	page, _ := strconv.Atoi(c.Query("page"))
	pageSize, _ := strconv.Atoi(c.Query("pageSize"))
	if pageSize == 0 {
		pageSize, _ = strconv.Atoi(c.Query("limit"))
	}
	start, err := parseHistoryTime(c.Query("start"))
	if err != nil {
		return service.HistoryFilter{}, err
	}
	end, err := parseHistoryTime(c.Query("end"))
	if err != nil {
		return service.HistoryFilter{}, err
	}
	if start != nil && end != nil && !start.Before(*end) {
		return service.HistoryFilter{}, errInvalidHistoryRange
	}
	return service.HistoryFilter{
		UserID:   userID,
		Username: c.Query("username"),
		Type:     strings.TrimSpace(c.Query("type")),
		Keyword:  c.Query("keyword"),
		Start:    start,
		End:      end,
		Page:     page,
		PageSize: pageSize,
	}, nil
}

var errInvalidHistoryRange = &historyQueryError{"开始时间必须早于结束时间"}

type historyQueryError struct{ text string }

func (e *historyQueryError) Error() string { return e.text }

func parseHistoryTime(value string) (*time.Time, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, nil
	}
	if parsed, err := time.Parse(time.RFC3339, value); err == nil {
		return &parsed, nil
	}
	if parsed, err := time.Parse("2006-01-02", value); err == nil {
		return &parsed, nil
	}
	return nil, &historyQueryError{"时间格式不正确"}
}
