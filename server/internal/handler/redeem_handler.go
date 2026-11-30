package handler

import (
	"errors"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type RedeemHandler struct {
	service *service.RedeemService
}

func NewRedeemHandler(service *service.RedeemService) *RedeemHandler {
	return &RedeemHandler{service: service}
}

// Redeem 让当前登录用户用兑换码充值点数。
func (h *RedeemHandler) Redeem(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		Code string `json:"code"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	if strings.TrimSpace(input.Code) == "" {
		response.Abort(c, 400, 400, "请输入兑换码")
		return
	}
	result, err := h.service.Redeem(session.ID, input.Code)
	if err != nil {
		h.writeRedeemError(c, err)
		return
	}
	response.OK(c, result)
}

func (h *RedeemHandler) writeRedeemError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, service.ErrRedeemCodeNotFound):
		// 404 让前端能区分"码打错了"和"码已被用掉"。
		response.Abort(c, 404, 404, err.Error())
	case errors.Is(err, service.ErrRedeemCodeUsed),
		errors.Is(err, service.ErrRedeemCodeRevoked),
		errors.Is(err, service.ErrRedeemCodeExpired):
		response.Abort(c, 409, 409, err.Error())
	default:
		response.Fail(c, 500, err.Error())
	}
}

// AdminGenerate 批量生成兑换码。
func (h *RedeemHandler) AdminGenerate(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		Count     int     `json:"count"`
		Credits   float64 `json:"credits"`
		Note      string  `json:"note"`
		ExpiresAt string  `json:"expiresAt"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	var expiresAt *time.Time
	if strings.TrimSpace(input.ExpiresAt) != "" {
		parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(input.ExpiresAt))
		if err != nil {
			response.Abort(c, 400, 400, "过期时间格式错误")
			return
		}
		expiresAt = &parsed
	}
	codes, err := h.service.Generate(service.GenerateInput{
		Count:     input.Count,
		Credits:   input.Credits,
		Note:      input.Note,
		ExpiresAt: expiresAt,
		CreatedBy: session.ID,
	})
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"codes": codes, "count": len(codes)})
}

// AdminList 列出兑换码，含未使用数量与未使用总额度。
func (h *RedeemHandler) AdminList(c *gin.Context) {
	result, err := h.service.List(service.RedeemListInput{
		Status:   c.Query("status"),
		BatchID:  c.Query("batchId"),
		Keyword:  c.Query("keyword"),
		Page:     atoiDefault(c.Query("page"), 1),
		PageSize: atoiDefault(c.Query("pageSize"), 20),
	})
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, result)
}

// AdminRevoke 作废选中的兑换码，只能作废还没用过的。
func (h *RedeemHandler) AdminRevoke(c *gin.Context) {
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
		response.Abort(c, 400, 400, "请选择兑换码")
		return
	}
	count, err := h.service.Revoke(ids)
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"count": count})
}

// PublicSettings 返回兑换码购买地址，供钱包展示「获取兑换码」按钮。
func (h *RedeemHandler) PublicSettings(c *gin.Context) {
	settings, err := h.service.ReadSettings()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, settings)
}

// AdminGetSettings 返回兑换码获取网站的配置。
func (h *RedeemHandler) AdminGetSettings(c *gin.Context) {
	settings, err := h.service.ReadSettings()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, settings)
}

// AdminSaveSettings 保存兑换码获取网站，留空表示不展示入口。
func (h *RedeemHandler) AdminSaveSettings(c *gin.Context) {
	var input service.RedeemSettings
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求参数格式错误")
		return
	}
	settings, err := h.service.WriteSettings(input)
	if err != nil {
		response.Fail(c, 400, err.Error())
		return
	}
	response.OK(c, settings)
}
