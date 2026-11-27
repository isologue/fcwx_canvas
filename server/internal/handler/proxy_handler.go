package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/auth"
	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type ProxyHandler struct {
	service *service.ProxyService
	credits *service.CreditService
}

func NewProxyHandler(service *service.ProxyService, credits *service.CreditService) *ProxyHandler {
	return &ProxyHandler{service: service, credits: credits}
}

// Forward 是 AI 请求的统一入口。
// 浏览器只带业务参数和一个 channelId（或受信任的 url），真实密钥在此注入。
//
// 计费也在这一层完成：解析请求体里的 model 得到单价，转发前扣点，
// 上游返回失败时自动退回。扣点不依赖前端自觉，绕过页面直接调代理同样会被计费。
func (h *ProxyHandler) Forward(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}

	targetURL := strings.TrimSpace(c.Query("url"))
	if targetURL == "" {
		response.Abort(c, 400, 400, "缺少上游 URL")
		return
	}

	// 前端用 ?channel= 指明渠道，服务端据此取真实密钥；同时兼容 X-Canvas-Channel 头。
	// 两者都不传说明请求不带渠道，无法托管密钥，也无法计费。
	userModelID := strings.TrimSpace(c.Query("um"))
	channelID := strings.TrimSpace(c.Query("channel"))
	if channelID == "" {
		channelID = strings.TrimSpace(c.GetHeader("X-Canvas-Channel"))
	}

	var body io.Reader
	var modelName string
	var rawBody []byte
	if c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead {
		// 需要读出 model 才能算钱，因此把 JSON 体收进内存（限制大小，避免被超大请求打爆）。
		// multipart（参考图/视频上传）不参与计费解析，直接流式转发。
		contentType := strings.ToLower(c.GetHeader("Content-Type"))
		if strings.HasPrefix(contentType, "application/json") {
			raw, err := io.ReadAll(io.LimitReader(c.Request.Body, maxBillableBodyBytes))
			if err != nil {
				response.Abort(c, 400, 400, "读取请求体失败")
				return
			}
			modelName = extractModelName(raw)
			rawBody = raw
			body = bytes.NewReader(raw)
		} else {
			body = c.Request.Body
		}
	}

	// 只有能识别出模型的请求才计费；查询类或非生成类请求不扣点。
	charge, err := h.chargeBeforeGenerate(session, channelID, modelName, userModelID, extractSeconds(rawBody))
	if err != nil {
		if errors.Is(err, service.ErrInsufficientCredit) {
			// 代理入口同样用真实 402，避免前端把"余额不足"当成普通失败重试。
			response.Abort(c, 402, 402, err.Error())
			return
		}
		response.Abort(c, 500, 500, err.Error())
		return
	}

	result, err := h.service.Do(service.ProxyRequest{
		ChannelID:   channelID,
		TargetURL:   targetURL,
		Method:      c.Request.Method,
		Header:      c.Request.Header,
		Body:        body,
		UserIsAdmin: session.Role == "admin",
	})
	if err != nil {
		// 请求根本没发出去，已扣的点数必须退回，否则用户会白扣一次。
		h.refundAfterFailure(session, charge, "上游请求失败")
		switch {
		case errors.Is(err, service.ErrUpstreamNotAllowed):
			response.Abort(c, 403, 403, err.Error())
		case errors.Is(err, service.ErrChannelNotFound):
			response.Abort(c, 400, 400, "渠道不存在或已停用")
		default:
			response.Abort(c, 502, 502, err.Error())
		}
		return
	}
	defer result.Body.Close()

	// 上游明确返回失败（4xx/5xx）也退回点数；只认 2xx 为成功。
	if result.Status < 200 || result.Status >= 300 {
		h.refundAfterFailure(session, charge, "上游返回失败")
	}

	// 原样透传状态码与响应头，保证前端能按上游语义解析（含 SSE 事件流）。
	for key, values := range service.SanitizeResponseHeader(result.Header) {
		for _, value := range values {
			c.Writer.Header().Add(key, value)
		}
	}
	if result.Header.Get("Content-Length") != "" {
		if size, err := strconv.Atoi(result.Header.Get("Content-Length")); err == nil {
			c.Writer.Header().Set("Content-Length", strconv.Itoa(size))
		}
	}

	c.Status(result.Status)
	// 用 io.Copy 逐块转发，流式响应不会被整体缓冲，文本模型的逐字输出可以正常呈现。
	_, _ = io.Copy(c.Writer, result.Body)
}

// 请求体上限：只用来读 model 字段，正常生成请求远小于此值。
const maxBillableBodyBytes = 8 << 20 // 8 MiB

// extractModelName 从 JSON 请求体里取 model 字段。
// 取不到（例如 /models 列表、任务轮询）就不计费。
func extractModelName(raw []byte) string {
	var payload struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return ""
	}
	return strings.TrimSpace(payload.Model)
}

// chargeBeforeGenerate 按模型单价扣点。管理员与免费模型不扣。
func (h *ProxyHandler) chargeBeforeGenerate(session *auth.Session, channelID, modelName, userModelID string, seconds int64) (service.ChargeResult, error) {
	/*
	 * 只有「创建生成任务」的请求才扣点：轮询任务状态（GET，无 body）也走这个代理，
	 * 之前按 um 分支直接扣了，导致生成一张图会被扣两次。
	 */
	if modelName == "" {
		return service.ChargeResult{Skipped: true}, nil
	}
	// 走用户模型的请求按用户模型定价（支持按次/按秒），否则退回渠道模型单价。
	if userModelID != "" {
		cost, displayName, err := h.credits.UserModelCost(userModelID, seconds)
		if err == nil && displayName != "" {
			modelName = displayName
		} else if err != nil {
			return service.ChargeResult{Skipped: true}, nil
		}
		if session.Role == "admin" {
			return service.ChargeResult{Cost: cost, Skipped: true}, nil
		}
		return h.credits.Charge(session.ID, channelID, userModelID, cost, modelName)
	}
	if modelName == "" || channelID == "" {
		return service.ChargeResult{Skipped: true}, nil
	}
	cost, err := h.credits.ModelCost(channelID, modelName)
	if err != nil {
		// 模型不在库里（例如临时模型名）不阻断调用，也不扣点。
		return service.ChargeResult{Skipped: true}, nil
	}
	if session.Role == "admin" {
		return service.ChargeResult{Cost: cost, Skipped: true}, nil
	}
	return h.credits.Charge(session.ID, channelID, modelName, cost, modelName)
}

// extractSeconds 从请求体里取时长，供按秒计费用；取不到按 1 秒算。
func extractSeconds(raw []byte) int64 {
	if len(raw) == 0 {
		return 1
	}
	var payload struct {
		Seconds  int64   `json:"seconds"`
		Duration float64 `json:"duration"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return 1
	}
	if payload.Seconds > 0 {
		return payload.Seconds
	}
	if payload.Duration > 0 {
		return int64(payload.Duration + 0.5)
	}
	return 1
}

// refundAfterFailure 在上游失败时退回已扣点数，退款失败只记录日志，不影响返回给前端的结果。
func (h *ProxyHandler) refundAfterFailure(session *auth.Session, charge service.ChargeResult, reason string) {
	if charge.Skipped || charge.Cost <= 0 {
		return
	}
	if err := h.credits.Refund(session.ID, charge.Cost, reason); err != nil {
		log.Printf("退回点数失败 user=%s cost=%d: %v", session.ID, charge.Cost, err)
	}
}