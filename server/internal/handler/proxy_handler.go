package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strconv"
	"sync"
	"time"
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
	// 生成请求的「待送达」登记：requestId -> 扣点信息，用于客户端离开时退款。
	pendingMu sync.Mutex
	pending   map[string]pendingCharge
}

type pendingCharge struct {
	userID    string
	cost      int64
	createdAt time.Time
}

func NewProxyHandler(service *service.ProxyService, credits *service.CreditService) *ProxyHandler {
	return &ProxyHandler{service: service, credits: credits, pending: map[string]pendingCharge{}}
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
	if err == nil && charge.Cost > 0 && !charge.Skipped {
		h.trackPendingCharge(c.GetHeader("X-Canvas-Request-Id"), session.ID, charge.Cost)
	}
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
		h.clearPendingCharge(c.GetHeader("X-Canvas-Request-Id"))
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
	copyErr := error(nil)
	if _, err := io.Copy(c.Writer, result.Body); err != nil {
		copyErr = err
	}
	/*
	 * 这里不清理待送达登记：任务创建成功后，异步任务可能在中途失败（上游报错 / 超时 / 内容拒绝），
	 * 那时前端会带同一个 requestId 调 Settle 结算退款。送达与否由前端判断：
	 * 页面在拿到响应前就离开 → sendBeacon 调 Abandon 退款。
	 */
	_ = copyErr
}

// Abandon 处理客户端离开时的「这次生成没送达」通知：核对还在待送达状态的扣点后退款。
//
// 前端给每个计费 POST 带上 X-Canvas-Request-Id；代理扣点时登记成「待送达」，
// 响应成功转发后移除。页面刷新 / 关闭时前端把仍然 pending 的 requestId 发给这里，
// 说明结果没送到用户手里，于是退款。
func (h *ProxyHandler) Abandon(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		RequestID string `json:"requestId"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || strings.TrimSpace(input.RequestID) == "" {
		response.Abort(c, 400, 400, "无效的请求 ID")
		return
	}
	requestID := strings.TrimSpace(input.RequestID)
	h.pendingMu.Lock()
	entry, exists := h.pending[requestID]
	if exists && (entry.userID != session.ID || time.Since(entry.createdAt) > time.Hour) {
		exists = false
	}
	if exists {
		delete(h.pending, requestID)
	}
	h.pendingMu.Unlock()
	if !exists {
		response.OK(c, gin.H{"refunded": false})
		return
	}
	if err := h.credits.Refund(session.ID, entry.cost, "生成请求未送达（页面已离开）"); err != nil {
		log.Printf("退回未送达点数失败 user=%s cost=%d: %v", session.ID, entry.cost, err)
		response.Fail(c, 500, "退款失败")
		return
	}
	response.OK(c, gin.H{"refunded": true, "cost": entry.cost})
}

// Settle 结算一次生成：任务最终失败时退款，成功时只清掉登记。
//
// 上游异步任务创建成功就算「调用完成」，但任务本身可能失败；这里允许前端在拿到终态后
// 带同一个 requestId 回来结算，失败就退款（上游对失败任务通常也会退渠道费用）。
func (h *ProxyHandler) Settle(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		RequestID string `json:"requestId"`
		Outcome   string `json:"outcome"`
		Reason    string `json:"reason"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || strings.TrimSpace(input.RequestID) == "" {
		response.Abort(c, 400, 400, "无效的请求 ID")
		return
	}
	requestID := strings.TrimSpace(input.RequestID)
	h.pendingMu.Lock()
	entry, exists := h.pending[requestID]
	if exists && (entry.userID != session.ID || time.Since(entry.createdAt) > time.Hour) {
		exists = false
	}
	if exists {
		delete(h.pending, requestID)
	}
	h.pendingMu.Unlock()
	if !exists {
		// 已经退过（创建失败 / 未送达）或过期，重复结算按幂等处理。
		response.OK(c, gin.H{"settled": false})
		return
	}
	if input.Outcome != "failed" {
		response.OK(c, gin.H{"settled": true, "refunded": false})
		return
	}
	reason := strings.TrimSpace(input.Reason)
	if reason == "" {
		reason = "生成任务失败，退回点数"
	}
	if err := h.credits.Refund(session.ID, entry.cost, reason); err != nil {
		log.Printf("生成失败退点失败 user=%s cost=%d: %v", session.ID, entry.cost, err)
		response.Fail(c, 500, "退款失败")
		return
	}
	response.OK(c, gin.H{"settled": true, "refunded": true, "cost": entry.cost})
}
func (h *ProxyHandler) trackPendingCharge(requestID, userID string, cost int64) {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" || cost <= 0 {
		return
	}
	h.pendingMu.Lock()
	defer h.pendingMu.Unlock()
	// 顺手清理一小时前的陈旧登记，避免内存无限增长。
	for key, entry := range h.pending {
		if time.Since(entry.createdAt) > time.Hour {
			delete(h.pending, key)
		}
	}
	h.pending[requestID] = pendingCharge{userID: userID, cost: cost, createdAt: time.Now()}
}

func (h *ProxyHandler) clearPendingCharge(requestID string) {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" {
		return
	}
	h.pendingMu.Lock()
	delete(h.pending, requestID)
	h.pendingMu.Unlock()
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