package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/auth"
	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type ProxyHandler struct {
	service *service.ProxyService
	credits *service.CreditService
	wallet  *service.WalletService
	// 生成请求的「待送达」登记：requestId -> 扣点信息，用于客户端离开时退款。
	pendingMu sync.Mutex
	pending   map[string]pendingCharge
}

type pendingCharge struct {
	userID    string
	cost      int64
	createdAt time.Time
}

func NewProxyHandler(service *service.ProxyService, credits *service.CreditService, wallet *service.WalletService) *ProxyHandler {
	return &ProxyHandler{service: service, credits: credits, wallet: wallet, pending: map[string]pendingCharge{}}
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

	// 前端用 ?credential= 指明使用哪把密钥（渠道下的接入点），服务端据此取真实密钥/协议；
	// 同时兼容 X-Canvas-Credential 头。都不传说明请求不带托管密钥，也无法计费。
	userModelID := strings.TrimSpace(c.Query("um"))
	credentialID := strings.TrimSpace(c.Query("credential"))
	if credentialID == "" {
		// 兼容旧前端缓存的 channel= 参数：迁移后它的值就是密钥 ID。
		credentialID = strings.TrimSpace(c.Query("channel"))
	}
	if credentialID == "" {
		credentialID = strings.TrimSpace(c.GetHeader("X-Canvas-Credential"))
	}
	if credentialID == "" {
		credentialID = strings.TrimSpace(c.GetHeader("X-Canvas-Channel"))
	}

	var body io.Reader
	var modelName string
	var rawBody []byte
	var multipartSeconds int64
	contentType := strings.ToLower(c.GetHeader("Content-Type"))
	if c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead {
		// 需要读出 model 才能算钱，因此把 JSON 体收进内存（限制大小，避免被超大请求打爆）。
		// multipart 先流式交给后面；BYOK 不需要平台计费，普通请求再缓存解析 model。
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

	// BYOK：用户绑定 MOAI 且渠道属于同一条中转时，用用户自己的 API Key，不扣平台点数。
	// 指定分组失败不换组；自动模式按价格顺序尝试全部候选分组。
	if route, applicable, byokErr := h.wallet.Plan(session.ID, credentialID, modelName); applicable {
		if byokErr != nil {
			response.Abort(c, 400, 400, byokErr.Error())
			return
		}
		h.forwardBYOK(c, session, route, targetURL, credentialID, rawBody, modelName)
		return
	} else if byokErr != nil {
		response.Abort(c, 500, 500, byokErr.Error())
		return
	}

	// multipart（参考图/视频）也要拿到 model 才能校验候选并按秒计费。
	// BYOK 已在上方直接转发；这里只处理走平台点数的请求。管理员切到渠道模式且没有 um 时保持原样流式转发。
	if strings.HasPrefix(contentType, "multipart/form-data") && credentialID != "" && (session.Role != "admin" || userModelID != "") {
		file, fields, err := bufferMultipartBody(c)
		if err != nil {
			if errors.Is(err, errMultipartBodyTooLarge) {
				response.Abort(c, 413, 413, "参考文件过大，无法计费校验")
				return
			}
			response.Abort(c, 400, 400, "读取 multipart 请求失败")
			return
		}
		defer func() {
			_ = file.Close()
			_ = os.Remove(file.Name())
		}()
		body = file
		rawBody = nil
		modelName = fields.Model
		multipartSeconds = fields.Seconds
	}
	// 只有能识别出模型的请求才计费；查询类或非生成类请求不扣点。
	seconds := extractSeconds(rawBody)
	if multipartSeconds > 0 {
		seconds = multipartSeconds
	}
	if querySeconds := parseSecondsValue(c.Query("seconds")); querySeconds > 0 {
		seconds = querySeconds
	}
	charge, err := h.chargeBeforeGenerate(session, credentialID, modelName, userModelID, seconds, c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead)
	if err == nil && charge.Cost > 0 && !charge.Skipped {
		h.trackPendingCharge(c.GetHeader("X-Canvas-Request-Id"), session.ID, charge.Cost)
	}
	if err != nil {
		if errors.Is(err, service.ErrInsufficientCredit) {
			// 代理入口同样用真实 402，避免前端把"余额不足"当成普通失败重试。
			response.Abort(c, 402, 402, err.Error())
			return
		}
		if errors.Is(err, service.ErrUserModelRequired) || errors.Is(err, service.ErrUserModelUnavailable) || errors.Is(err, service.ErrUserModelMismatch) {
			response.Abort(c, 403, 403, err.Error())
			return
		}
		response.Abort(c, 500, 500, err.Error())
		return
	}

	result, err := h.service.Do(service.ProxyRequest{
		CredentialID: credentialID,
		TargetURL:    targetURL,
		Method:       c.Request.Method,
		Header:       c.Request.Header,
		Body:         body,
		UserIsAdmin:  session.Role == "admin",
	})
	if err != nil {
		// 请求根本没发出去，已扣的点数必须退回，否则用户会白扣一次。
		h.refundAfterFailure(session, charge, "上游请求失败")
		// 这里已经退过款，清掉待结算登记，避免前端拿到错误后再调 Settle 重复退款。
		h.clearPendingCharge(c.GetHeader("X-Canvas-Request-Id"))
		switch {
		case errors.Is(err, service.ErrUpstreamNotAllowed):
			response.Abort(c, 403, 403, err.Error())
		case errors.Is(err, service.ErrChannelNotFound):
			response.Abort(c, 400, 400, "渠道不存在或已停用")
		case errors.Is(err, service.ErrCredentialNotFound):
			response.Abort(c, 400, 400, "密钥不存在或已停用")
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
	 * 那时前端会带同一个 requestId 调 Settle 结算退款。
	 * 页面在拿到响应前就离开 → sendBeacon 按「已消费」结算（不退款：请求已经发给上游了）。
	 */
	_ = copyErr
}

// Settle 结算一次生成：任务最终失败时退款，成功时只清掉登记。
//
// 上游异步任务创建成功就算「调用完成」，但任务本身可能失败；这里允许前端在拿到终态后
// 带同一个 requestId 回来结算，失败就退款（上游对失败任务通常也会退渠道费用）。
// 页面在拿到响应前离开时，前端也会按「已消费」调一次这里，因为请求已经发给上游了。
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

// forwardBYOK 用用户自己的 MOAI API Key 转发请求：
//   - 指定分组：只试这一组，失败直接返回，不换组；
//   - 自动分组：按价格顺序逐个尝试（有几个组就试几个），不可重试错误立即停止。
func (h *ProxyHandler) forwardBYOK(c *gin.Context, session *auth.Session, route *service.BYOKRoute, targetURL, credentialID string, rawBody []byte, modelName string) {
	if len(route.Groups) == 0 {
		response.Abort(c, 400, 400, "没有可用的 MOAI 分组")
		return
	}
	groups := route.Groups
	// multipart 等非 JSON 请求没法回放请求体，只能试第一个候选组。
	if rawBody == nil {
		groups = groups[:1]
	}
	var (
		lastErr    error
		lastStatus int
		lastHeader http.Header
		lastBody   []byte
	)
	for index, group := range groups {
		key, err := h.wallet.KeyForGroup(route, group)
		if err != nil {
			lastErr = err
			if route.Designated {
				break
			}
			continue
		}
		var body io.Reader
		if rawBody != nil {
			body = bytes.NewReader(rawBody)
		} else {
			body = c.Request.Body
		}
		resp, err := h.service.Do(service.ProxyRequest{
			CredentialID: credentialID,
			TargetURL:    targetURL,
			Method:       c.Request.Method,
			Header:       c.Request.Header,
			Body:         body,
			UserIsAdmin:  session.Role == "admin",
			OverrideKey:  key,
		})
		if err != nil {
			lastErr = err
			if route.Designated || rawBody == nil {
				break
			}
			continue
		}
		if resp.Status >= 200 && resp.Status < 300 {
			_ = h.wallet.MarkUsed(route.BindingID, group)
			h.writeBYOKResponse(c, resp.Status, resp.Header, resp.Body, group)
			return
		}
		data, readErr := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		_ = resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			break
		}
		lastStatus, lastHeader, lastBody = resp.Status, resp.Header, data
		if route.Designated || rawBody == nil || index == len(groups)-1 {
			break
		}
		if !shouldRetryBYOK(resp.Status, string(data)) {
			break
		}
		// key 失效（401/403）时删掉本地缓存，下一组会重新创建。
		if resp.Status == 401 || resp.Status == 403 {
			h.wallet.InvalidateKey(route, group)
		}
	}
	if lastStatus != 0 {
		for key, values := range service.SanitizeResponseHeader(lastHeader) {
			for _, value := range values {
				c.Writer.Header().Add(key, value)
			}
		}
		c.Writer.Header().Set("X-Canvas-BYOK", "1")
		c.Status(lastStatus)
		_, _ = c.Writer.Write(lastBody)
		return
	}
	if lastErr != nil {
		response.Abort(c, 502, 502, lastErr.Error())
		return
	}
	response.Abort(c, 502, 502, "MOAI 上游请求失败")
}

// writeBYOKResponse 把上游成功响应原样写回，并带上本次使用的分组，方便排查/对账。
func (h *ProxyHandler) writeBYOKResponse(c *gin.Context, status int, header http.Header, body io.ReadCloser, group string) {
	if body != nil {
		defer body.Close()
	}
	for key, values := range service.SanitizeResponseHeader(header) {
		for _, value := range values {
			c.Writer.Header().Add(key, value)
		}
	}
	c.Writer.Header().Set("X-Canvas-BYOK", "1")
	if group != "" {
		c.Writer.Header().Set("X-Canvas-Relay-Group", group)
	}
	c.Status(status)
	if body != nil {
		_, _ = io.Copy(c.Writer, body)
	}
}

// shouldRetryBYOK 判断自动模式下是否换下一个分组重试。
// 余额不足、内容拒绝、参数错误不重试；5xx/429/分组不可用/key 失效才重试。
func shouldRetryBYOK(status int, body string) bool {
	switch {
	case status == 401 || status == 403 || status == 429:
		return true
	case status == 402 || status == 400 || status == 404 || status == 413 || status == 422:
		return false
	case status >= 500:
		return true
	}
	lower := strings.ToLower(body)
	if strings.Contains(body, "内容拒绝") || strings.Contains(lower, "content_refused") || strings.Contains(lower, "refusal") {
		return false
	}
	if strings.Contains(body, "无可用渠道") || strings.Contains(body, "分组不可用") || strings.Contains(lower, "no available channel") {
		return true
	}
	return false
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

// chargeBeforeGenerate 按用户模型扣点。管理员切到渠道模型调试时允许免费，普通用户必须带有效 um。
func (h *ProxyHandler) chargeBeforeGenerate(session *auth.Session, credentialID, modelName, userModelID string, seconds int64, billableWrite bool) (service.ChargeResult, error) {
	/*
	 * 只有「创建生成任务」的请求才扣点：轮询任务状态（GET，无 body）也走这个代理，
	 * 之前按 um 分支直接扣了，导致生成一张图会被扣两次。
	 */
	if modelName == "" && !billableWrite {
		return service.ChargeResult{Skipped: true}, nil
	}
	// 没有托管密钥的请求不走平台计费，只可能是外部地址直连/调试。
	if credentialID == "" {
		return service.ChargeResult{Skipped: true}, nil
	}
	if userModelID == "" {
		// 管理员切到「渠道」模式调试时不扣点；普通用户不允许绕过用户模型直接白嫖托管渠道。
		if session.Role == "admin" {
			return service.ChargeResult{Skipped: true}, nil
		}
		return service.ChargeResult{}, service.ErrUserModelRequired
	}
	cost, displayName, err := h.credits.UserModelCost(userModelID, seconds)
	if err != nil {
		return service.ChargeResult{}, service.ErrUserModelUnavailable
	}
	// 防止拿便宜的 um 搭配更贵的渠道模型：JSON 请求校验「密钥 + 模型」候选；multipart 至少校验密钥属于候选。
	if billableWrite {
		allowed := false
		if modelName != "" {
			allowed = h.credits.UserModelAllowsCandidate(userModelID, credentialID, modelName)
		} else {
			allowed = h.credits.UserModelAllowsCredential(userModelID, credentialID)
		}
		if !allowed {
			return service.ChargeResult{}, service.ErrUserModelMismatch
		}
	}
	if displayName != "" {
		modelName = displayName
	}
	// 管理员同样按用户模型扣点，方便测试点数消耗与对账。
	return h.credits.Charge(session.ID, credentialID, userModelID, cost, modelName)
}

var errMultipartBodyTooLarge = errors.New("multipart body too large")

const maxMultipartBillableBodyBytes = 512 << 20 // 512 MiB

type multipartBillingFields struct {
	Model   string
	Seconds int64
}

// bufferMultipartBody 把 multipart 请求体落到临时文件，解析 model/seconds/duration 后再从头转发。
// 这样普通用户无法用「便宜用户模型 + multipart 里写更贵模型」绕过候选校验。
func bufferMultipartBody(c *gin.Context) (*os.File, multipartBillingFields, error) {
	header := c.GetHeader("Content-Type")
	mediaType, params, err := mime.ParseMediaType(header)
	if err != nil || !strings.EqualFold(mediaType, "multipart/form-data") || params["boundary"] == "" {
		return nil, multipartBillingFields{}, errors.New("invalid multipart content-type")
	}
	file, err := os.CreateTemp("", "canvas-proxy-multipart-")
	if err != nil {
		return nil, multipartBillingFields{}, err
	}
	cleanup := func() {
		_ = file.Close()
		_ = os.Remove(file.Name())
	}
	written, err := io.Copy(file, io.LimitReader(c.Request.Body, maxMultipartBillableBodyBytes+1))
	if err != nil {
		cleanup()
		return nil, multipartBillingFields{}, err
	}
	if written > maxMultipartBillableBodyBytes {
		cleanup()
		return nil, multipartBillingFields{}, errMultipartBodyTooLarge
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		cleanup()
		return nil, multipartBillingFields{}, err
	}

	fields := multipartBillingFields{}
	reader := multipart.NewReader(file, params["boundary"])
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			cleanup()
			return nil, multipartBillingFields{}, err
		}
		switch part.FormName() {
		case "model":
			value, err := io.ReadAll(io.LimitReader(part, 4096))
			if err != nil {
				cleanup()
				return nil, multipartBillingFields{}, err
			}
			fields.Model = strings.TrimSpace(string(value))
		case "seconds", "duration":
			value, err := io.ReadAll(io.LimitReader(part, 64))
			if err != nil {
				cleanup()
				return nil, multipartBillingFields{}, err
			}
			if seconds := parseSecondsValue(strings.TrimSpace(string(value))); seconds > 0 && fields.Seconds == 0 {
				fields.Seconds = seconds
			}
		}
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		cleanup()
		return nil, multipartBillingFields{}, err
	}
	return file, fields, nil
}

// extractSeconds 从请求体里取时长，供按秒计费用；取不到按 1 秒算。
func extractSeconds(raw []byte) int64 {
	if len(raw) == 0 {
		return 1
	}
	var payload struct {
		Seconds  json.RawMessage `json:"seconds"`
		Duration json.RawMessage `json:"duration"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return 1
	}
	// 前端视频参数里 seconds 可能是字符串 "6" 也可能是数字 6，duration 同理。
	if seconds := parseSecondsValue(string(payload.Seconds)); seconds > 0 {
		return seconds
	}
	if duration := parseSecondsValue(string(payload.Duration)); duration > 0 {
		return duration
	}
	return 1
}

// parseSecondsValue 解析 JSON 字段或查询参数里的秒数；支持数字和带引号的数字。
func parseSecondsValue(value string) int64 {
	text := strings.TrimSpace(value)
	if text == "" || text == "null" {
		return 0
	}
	text = strings.Trim(text, `"`)
	seconds, err := strconv.ParseFloat(text, 64)
	if err != nil || seconds <= 0 {
		return 0
	}
	return int64(seconds + 0.5)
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
