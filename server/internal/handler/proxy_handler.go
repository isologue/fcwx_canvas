package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/auth"
	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

type ProxyHandler struct {
	service *service.ProxyService
	credits *service.CreditService
	wallet  *service.WalletService
}

func NewProxyHandler(service *service.ProxyService, credits *service.CreditService, wallet *service.WalletService) *ProxyHandler {
	return &ProxyHandler{service: service, credits: credits, wallet: wallet}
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
	// Midjourney II 的生成与动作统一走生成任务（/api/generation/jobs）：任务入口会做
	// 源任务归属、回源渠道与档位校验。旧代理没有这套校验，直接拒绝，避免绕过归属检查
	// 或按伪造的模型/提示词少扣点。
	if service.IsMidjourneyEndpointURL(targetURL) {
		response.Abort(c, 400, 400, "Midjourney II 请求请通过生成任务提交")
		return
	}
	// Midjourney 原生异步协议同样必须走生成任务入口：动作回源、操作计价与任务归属都在任务层校验。
	if service.IsMidjourneyNativeEndpointURL(targetURL) {
		response.Abort(c, 400, 400, "Midjourney 原生请求请通过生成任务提交")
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
	apiFormat := ""
	if credentialID != "" {
		if format, formatErr := h.service.CredentialAPIFormat(credentialID); formatErr == nil {
			apiFormat = format
		}
	}
	imageEndpoint := isImageBillingEndpoint(targetURL)

	var body io.Reader
	var modelName string
	var rawBody []byte
	var multipartSeconds int64
	var multipartQualities []string
	var multipartParsed bool
	var multipartHasSeconds bool
	contentType := strings.ToLower(c.GetHeader("Content-Type"))
	if c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead {
		// 需要读出 model 才能算钱，因此把 JSON 体收进内存（限制大小，避免被超大请求打爆）。
		// multipart 在下面缓存解析 model（BYOK 写请求同样要授权/校验重复 model）；
		// 管理员切到渠道模式且没有 um 时保持原样流式转发。
		if strings.HasPrefix(contentType, "application/json") {
			raw, err := io.ReadAll(io.LimitReader(c.Request.Body, maxBillableBodyBytes))
			if err != nil {
				response.Abort(c, 400, 400, "读取请求体失败")
				return
			}
			if fieldErr := service.ValidateBillingJSON(raw, apiFormat); fieldErr != nil {
				response.Abort(c, 400, 400, fieldErr.Error())
				return
			}
			extractedModel, modelErr := service.ExtractJSONModelStrict(raw)
			if modelErr != nil {
				response.Abort(c, 400, 400, modelErr.Error())
				return
			}
			modelName = extractedModel
			rawBody = raw
			body = bytes.NewReader(raw)
		} else {
			body = c.Request.Body
		}
	}

	// Gemini 等协议把模型名放在 URL 路径（/models/<model>:generateContent），body 里没有 model。
	// 地址上的模型才是上游实际路由的模型：body 同时声明了不同的 model 属于自相矛盾，
	// 必须拒绝，否则可以「按便宜模型校验扣费、按地址调用昂贵模型」。
	urlModel := extractModelFromURL(targetURL)

	// multipart（参考图/视频）必须在 BYOK 判断之前解析出 model：
	// BYOK 只是免平台扣点，写请求仍要校验用户模型/候选；重复/冲突的 model 也必须先拒绝。
	// 管理员切到渠道模式且没有 um 时保持原样流式转发（既有调试路径）。
	if strings.HasPrefix(contentType, "multipart/form-data") && credentialID != "" && (session.Role != "admin" || userModelID != "") {
		file, fields, err := bufferMultipartBody(c)
		if err != nil {
			if errors.Is(err, errMultipartBodyTooLarge) {
				response.Abort(c, 413, 413, "参考文件过大，无法计费校验")
				return
			}
			if errors.Is(err, service.ErrBillingModelConflict) || errors.Is(err, service.ErrInvalidBillingSeconds) {
				response.Abort(c, 400, 400, err.Error())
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
		multipartParsed = true
		multipartHasSeconds = fields.HasSeconds
		multipartQualities = billingCandidates(fields.Resolutions, fields.Qualities, imageEndpoint)
	}
	// 地址模型与请求体/表单模型不一致时必须拒绝（multipart 的 model 在上方才解析出来）。
	if urlModel != "" {
		if modelName != "" && !strings.EqualFold(modelName, urlModel) {
			response.Abort(c, 400, 400, fmt.Sprintf("请求体模型 %q 与地址中的模型 %q 不一致", modelName, urlModel))
			return
		}
		modelName = urlModel
	}

	// BYOK：用户绑定 MOAI 且渠道属于同一条中转时，用用户自己的 API Key，不扣平台点数。
	// 指定分组失败不换组；自动模式按价格顺序尝试全部候选分组。
	// 写请求仍必须先过用户模型/候选授权（跳过平台扣点不等于跳过授权）。
	if route, applicable, byokErr := h.wallet.Plan(session.ID, credentialID, modelName); applicable {
		if byokErr != nil {
			response.Abort(c, 400, 400, byokErr.Error())
			return
		}
		if c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead {
			if authErr := h.authorizeGenerationWrite(session, credentialID, modelName, userModelID); authErr != nil {
				if isUserModelAuthorizationError(authErr) {
					response.Abort(c, 403, 403, authErr.Error())
				} else {
					response.Abort(c, 500, 500, authErr.Error())
				}
				return
			}
		}
		h.forwardBYOK(c, session, route, targetURL, credentialID, rawBody, body, modelName)
		return
	} else if byokErr != nil {
		response.Abort(c, 500, 500, byokErr.Error())
		return
	}

	// 只有能识别出模型的请求才计费；查询类或非生成类请求不扣点。
	seconds, bodyHasSeconds, err := extractSecondsField(rawBody)
	if err != nil {
		response.Abort(c, 400, 400, err.Error())
		return
	}
	if multipartParsed {
		seconds, bodyHasSeconds = multipartSeconds, multipartHasSeconds
	}
	queryRaw := strings.TrimSpace(c.Query("seconds"))
	if queryRaw != "" {
		querySeconds, err := parseQuerySeconds(queryRaw)
		if err != nil {
			response.Abort(c, 400, 400, err.Error())
			return
		}
		if bodyHasSeconds && querySeconds != seconds {
			response.Abort(c, 400, 400, "seconds 查询参数与请求体时长不一致")
			return
		}
		if !bodyHasSeconds {
			seconds, bodyHasSeconds = querySeconds, true
		}
	}
	if !bodyHasSeconds {
		seconds = 1
	}
	if seconds < 1 || seconds > maxBillingSeconds {
		response.Abort(c, 400, 400, fmt.Sprintf("时长需要在 1-%d 秒之间", maxBillingSeconds))
		return
	}
	qualities, imageContext := extractBillingQualities(rawBody, apiFormat, imageEndpoint)
	if multipartParsed {
		qualities = multipartQualities
		imageContext = imageEndpoint
	}
	billableWrite := c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead
	charge, err := h.chargeBeforeGenerate(session, credentialID, modelName, userModelID, seconds, imageContext, qualities, billableWrite)
	if err != nil {
		if errors.Is(err, service.ErrInsufficientCredit) {
			// 代理入口同样用真实 402，避免前端把"余额不足"当成普通失败重试。
			response.Abort(c, 402, 402, err.Error())
			return
		}
		if errors.Is(err, service.ErrInvalidBillingSeconds) {
			response.Abort(c, 400, 400, err.Error())
			return
		}
		if isUserModelAuthorizationError(err) {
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
	if _, err := io.Copy(c.Writer, result.Body); err != nil {
		return
	}
}

// forwardBYOK 用用户自己的 MOAI API Key 转发请求：
//   - 指定分组：只试这一组，失败直接返回，不换组；
//   - 自动分组：按价格顺序逐个尝试（有几个组就试几个），不可重试错误立即停止。
func (h *ProxyHandler) forwardBYOK(c *gin.Context, session *auth.Session, route *service.BYOKRoute, targetURL, credentialID string, rawBody []byte, bodyReader io.Reader, modelName string) {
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
			body = bodyReader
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

// extractModelFromURL 从 Gemini 风格的 URL 路径里取模型名（/v1beta/models/<model>:generateContent）。
func extractModelFromURL(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	segments := strings.Split(strings.Trim(parsed.Path, "/"), "/")
	for index, segment := range segments {
		if segment != "models" && segment != "model" {
			continue
		}
		modelIndex := index + 1
		for modelIndex < len(segments) && (segments[modelIndex] == "models" || segments[modelIndex] == "model") {
			modelIndex++
		}
		if modelIndex >= len(segments) {
			return ""
		}
		modelName := segments[modelIndex]
		if colon := strings.Index(modelName, ":"); colon >= 0 {
			modelName = modelName[:colon]
		}
		if decoded, err := url.PathUnescape(modelName); err == nil {
			modelName = decoded
		}
		return strings.TrimSpace(modelName)
	}
	return ""
}

// isUserModelAuthorizationError 判断是否为用户模型/候选授权类错误（代理入口统一映射 403）。
func isUserModelAuthorizationError(err error) bool {
	return errors.Is(err, service.ErrUserModelRequired) ||
		errors.Is(err, service.ErrUserModelUnavailable) ||
		errors.Is(err, service.ErrUserModelMismatch) ||
		errors.Is(err, service.ErrModelUnidentifiable)
}

// authorizeGenerationWrite 校验 BYOK 写请求的用户模型授权（不扣点）。
// 与生成任务共用 CreditService.AuthorizeGenerationWrite，避免「BYOK 免扣点就跳过候选校验」。
func (h *ProxyHandler) authorizeGenerationWrite(session *auth.Session, credentialID, modelName, userModelID string) error {
	return h.credits.AuthorizeGenerationWrite(service.ChargeForGenerationInput{
		UserID:        session.ID,
		Role:          session.Role,
		CredentialID:  credentialID,
		UserModelID:   userModelID,
		ModelName:     modelName,
		BillableWrite: true,
		SkipCharge:    true,
	})
}

// chargeBeforeGenerate 按用户模型扣点。管理员切到渠道模型调试时允许免费，普通用户必须带有效 um。
func (h *ProxyHandler) chargeBeforeGenerate(session *auth.Session, credentialID, modelName, userModelID string, seconds int64, imageContext bool, qualities []string, billableWrite bool) (service.ChargeResult, error) {
	if !billableWrite {
		return service.ChargeResult{Skipped: true}, nil
	}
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
	cost, displayName, err := h.credits.UserModelCost(userModelID, seconds, imageContext, qualities...)
	if err != nil {
		return service.ChargeResult{}, service.ErrUserModelUnavailable
	}
	// 防止拿便宜的 um 搭配更贵的渠道模型：写请求必须能识别出模型，并校验「密钥 + 模型」候选。
	if billableWrite {
		if modelName == "" {
			return service.ChargeResult{}, service.ErrModelUnidentifiable
		}
		if !h.credits.UserModelAllowsCandidate(userModelID, credentialID, modelName) {
			return service.ChargeResult{}, service.ErrUserModelMismatch
		}
	}
	if displayName != "" {
		modelName = displayName
	}
	// 管理员同样按用户模型扣点，方便测试点数消耗与对账。
	// 代理链路没有前端登记的 requestId，结算与退款按金额直接进行。
	return h.credits.Charge(session.ID, credentialID, userModelID, cost, modelName, "")
}

var errMultipartBodyTooLarge = errors.New("multipart body too large")

const maxMultipartBillableBodyBytes = 512 << 20 // 512 MiB

type multipartBillingFields struct {
	Model       string
	HasModel    bool
	Seconds     int64
	HasSeconds  bool
	Resolutions []string
	Qualities   []string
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
			value, err := io.ReadAll(io.LimitReader(part, 4097))
			if err != nil {
				cleanup()
				return nil, multipartBillingFields{}, err
			}
			if len(value) > 4096 {
				cleanup()
				return nil, multipartBillingFields{}, errors.New("multipart model 字段过长")
			}
			// 与 service.ParseBillingParams 的 parseMultipartBilling 保持一致：
			// 重复 model 只要出现不同取值就拒绝（原始 body 会原样转发，上游可能按首值或末值解析）；
			// 相同值可以接受，空值忽略。
			text := strings.TrimSpace(string(value))
			if text == "" {
				continue
			}
			if fields.HasModel {
				if !strings.EqualFold(fields.Model, text) {
					cleanup()
					return nil, multipartBillingFields{}, fmt.Errorf("%w: multipart 里出现多个不同的 model 字段（%q 与 %q）", service.ErrBillingModelConflict, fields.Model, text)
				}
				continue
			}
			fields.Model, fields.HasModel = text, true
		case "seconds", "duration":
			value, err := io.ReadAll(io.LimitReader(part, 64))
			if err != nil {
				cleanup()
				return nil, multipartBillingFields{}, err
			}
			parsed, err := parseQuerySeconds(strings.TrimSpace(string(value)))
			if err != nil {
				cleanup()
				return nil, multipartBillingFields{}, err
			}
			if fields.HasSeconds && fields.Seconds != parsed {
				cleanup()
				return nil, multipartBillingFields{}, fmt.Errorf("%w: multipart 里 seconds 与 duration 不一致（%d 与 %d）", service.ErrInvalidBillingSeconds, fields.Seconds, parsed)
			}
			fields.Seconds, fields.HasSeconds = parsed, true
		case "resolution", "vquality", "size":
			value, err := io.ReadAll(io.LimitReader(part, 128))
			if err != nil {
				cleanup()
				return nil, multipartBillingFields{}, err
			}
			if text := strings.TrimSpace(string(value)); text != "" {
				fields.Resolutions = append(fields.Resolutions, text)
			}
		case "quality":
			value, err := io.ReadAll(io.LimitReader(part, 128))
			if err != nil {
				cleanup()
				return nil, multipartBillingFields{}, err
			}
			if text := strings.TrimSpace(string(value)); text != "" {
				fields.Qualities = append(fields.Qualities, text)
			}
		}
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		cleanup()
		return nil, multipartBillingFields{}, err
	}
	return file, fields, nil
}

const maxBillingSeconds int64 = 3600

// parseQuerySeconds 解析秒数字段；缺失由调用方判断，非法值/超范围直接报错。
func parseQuerySeconds(value string) (int64, error) {
	seconds := parseSecondsValue(value)
	if seconds < 1 {
		return 0, errors.New("秒数必须是正整数")
	}
	if seconds > maxBillingSeconds {
		return 0, fmt.Errorf("秒数不能超过 %d", maxBillingSeconds)
	}
	return seconds, nil
}

// extractSecondsField 解析 JSON 请求体里的 seconds/duration；返回是否真正带了时长。
func extractSecondsField(raw []byte) (int64, bool, error) {
	if len(raw) == 0 {
		return 0, false, nil
	}
	var payload struct {
		Seconds    json.RawMessage `json:"seconds"`
		Duration   json.RawMessage `json:"duration"`
		Parameters struct {
			DurationSeconds json.RawMessage `json:"durationSeconds"`
			Duration        json.RawMessage `json:"duration"`
		} `json:"parameters"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return 0, false, nil
	}
	values := make([]int64, 0, 4)
	parse := func(rawValue json.RawMessage) error {
		text := strings.TrimSpace(string(rawValue))
		if text == "" || text == "null" {
			return nil
		}
		parsed, err := parseQuerySeconds(strings.Trim(text, `"`))
		if err != nil {
			return err
		}
		values = append(values, parsed)
		return nil
	}
	for _, rawValue := range []json.RawMessage{payload.Seconds, payload.Duration, payload.Parameters.DurationSeconds, payload.Parameters.Duration} {
		if err := parse(rawValue); err != nil {
			return 0, false, err
		}
	}
	if len(values) == 0 {
		return 0, false, nil
	}
	for _, value := range values[1:] {
		if value != values[0] {
			return 0, false, errors.New("seconds、duration 与 parameters.durationSeconds 不一致")
		}
	}
	return values[0], true, nil
}

// isImageBillingEndpoint 只认真正的图片接口，避免由请求体字段猜测上下文。
func isImageBillingEndpoint(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	path := strings.ToLower(parsed.Path)
	if strings.Contains(path, "/images/generations") || strings.Contains(path, "/images/edits") {
		return true
	}
	return false
}

// extractBillingQualities 从 JSON 请求体里取清晰度/质量候选。
// 同时返回原始清晰度（视频用）和「清晰度|质量」组合（图片用）。
// apiFormat 与 imageContext 由服务端根据渠道协议和目标接口确定，不能由请求体字段猜测。
func extractBillingQualities(raw []byte, apiFormat string, imageContext bool) ([]string, bool) {
	if len(raw) == 0 {
		return nil, imageContext
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, imageContext
	}
	// 只有渠道协议确实是 Gemini 时，generationConfig.imageConfig.imageSize 才是实际生效字段；
	// 其他协议里的同名字段只是转发附带的额外参数，不能覆盖真实 size/quality。
	if strings.EqualFold(apiFormat, "gemini") {
		if generationConfig, ok := payload["generationConfig"].(map[string]any); ok {
			if imageConfig, ok := generationConfig["imageConfig"].(map[string]any); ok {
				if imageSize, ok := imageConfig["imageSize"].(string); ok && strings.TrimSpace(imageSize) != "" {
					return billingCandidates([]string{imageSize}, nil, true), true
				}
			}
		}
	}
	resolutions := make([]string, 0, 4)
	qualities := make([]string, 0, 2)
	addString := func(target *[]string, value any) {
		switch typed := value.(type) {
		case string:
			if text := strings.TrimSpace(typed); text != "" {
				*target = append(*target, text)
			}
		case float64:
			*target = append(*target, strconv.FormatFloat(typed, 'f', -1, 64))
		}
	}
	for _, key := range []string{"resolution", "vquality", "size"} {
		addString(&resolutions, payload[key])
	}
	addString(&qualities, payload["quality"])
	if parameters, ok := payload["parameters"].(map[string]any); ok {
		for _, key := range []string{"resolution", "vquality", "size"} {
			addString(&resolutions, parameters[key])
		}
		addString(&qualities, parameters["quality"])
	}
	return billingCandidates(resolutions, qualities, imageContext), imageContext
}

func billingCandidates(resolutions, qualities []string, imageContext bool) []string {
	candidates := make([]string, 0, len(resolutions)+len(qualities)+len(resolutions)*5)
	candidates = append(candidates, resolutions...)
	candidates = append(candidates, qualities...)
	if !imageContext {
		return candidates
	}
	for _, resolution := range resolutions {
		imageResolution := service.NormalizeImageResolution(resolution)
		if imageResolution == "" {
			continue
		}
		matched := make([]string, 0, len(qualities))
		for _, quality := range qualities {
			if imageQuality := service.NormalizeImageQuality(quality); imageQuality != "" {
				matched = append(matched, imageQuality)
			}
		}
		// 没有质量字段（Gemini imageSize）或质量是 auto 这类无法识别值时，
		// 把所有质量档位都作为候选，计价时会取最高价，避免少扣。
		if len(matched) == 0 {
			matched = service.ImageQualityKeys()
		}
		for _, quality := range matched {
			candidates = append(candidates, imageResolution+"|"+quality)
		}
	}
	return candidates
}

// extractSeconds 从请求体里取时长，供按秒计费用；取不到按 1 秒算。
func extractSeconds(raw []byte) int64 {
	if len(raw) == 0 {
		return 1
	}
	var payload struct {
		Seconds    json.RawMessage `json:"seconds"`
		Duration   json.RawMessage `json:"duration"`
		Parameters struct {
			DurationSeconds json.RawMessage `json:"durationSeconds"`
			Duration        json.RawMessage `json:"duration"`
		} `json:"parameters"`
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
	if seconds := parseSecondsValue(string(payload.Parameters.DurationSeconds)); seconds > 0 {
		return seconds
	}
	if duration := parseSecondsValue(string(payload.Parameters.Duration)); duration > 0 {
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
