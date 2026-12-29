package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

// maxJobUploadBytes 是任务提交允许的最大请求体。
// 视频带参考图走 multipart 时会比较大，但超过这个量级基本不是正常生成请求。
const maxJobUploadBytes = 192 << 20 // 192 MiB

// GenerationJobHandler 暴露后端生成任务的提交与查询接口。
//
// 非流式生成（图片 / 视频 / 音频 / 可编辑文件）都由服务端持有执行，
// 浏览器只在提交后轮询状态，因此切页、刷新、关闭都不影响任务。
//
// 提交接口直接接收「本来要发给上游代理的原始请求体」，上游地址和渠道线索走查询参数，
// 所以前端不需要按协议再实现一套请求体序列化，服务端也不需要理解各种协议。
type GenerationJobHandler struct {
	service  *service.GenerationJobService
	settings *service.GenerationJobSettingsService
}

func NewGenerationJobHandler(service *service.GenerationJobService, settings *service.GenerationJobSettingsService) *GenerationJobHandler {
	return &GenerationJobHandler{service: service, settings: settings}
}

// Create 提交一个生成任务。
func (h *GenerationJobHandler) Create(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	targetURL := strings.TrimSpace(c.Query("url"))
	if targetURL == "" {
		response.Abort(c, 400, 400, "缺少上游地址")
		return
	}
	contentType := strings.TrimSpace(c.GetHeader("Content-Type"))
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, maxJobUploadBytes+1))
	if err != nil {
		response.Abort(c, 400, 400, "读取请求体失败")
		return
	}
	if int64(len(body)) > maxJobUploadBytes {
		response.Abort(c, 413, 413, "请求体过大，无法提交生成任务")
		return
	}
	submitID, consistent := resolveSubmitID(c.GetHeader("Idempotency-Key"), c.Query("submitId"))
	if !consistent {
		response.Abort(c, 400, 400, "Idempotency-Key 与 submitId 不一致")
		return
	}
	var confirmation *service.GenerationEstimateView
	if raw := c.GetHeader("X-Canvas-Billing-Confirmation"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &confirmation); err != nil || confirmation == nil || confirmation.Points < 0 {
			response.Abort(c, 400, 400, "付款确认格式错误")
			return
		}
	}
	job, err := h.service.Create(service.CreateGenerationJobInput{
		BillingConfirmation: confirmation,
		PricingVersion:      strings.TrimSpace(c.GetHeader("X-Canvas-Pricing-Version")),
		UserID:              session.ID,
		UserRole:            session.Role,
		Kind:                c.Query("kind"),
		Model:               c.Query("model"),
		TargetURL:           targetURL,
		Method:              c.Query("method"),
		Header:              filterJobHeaders(c.Request.Header),
		Body:                body,
		ContentType:         contentType,
		CredentialID:        c.Query("credential"),
		UserModelID:         c.Query("um"),
		RequestParams:       strings.TrimSpace(c.Query("requestParams")),
		MidjourneyMode:      strings.TrimSpace(c.Query("speed")),
		SubmitID:            submitID,
	})
	if err != nil {
		abortJobError(c, err)
		return
	}
	response.OK(c, job)
}

// GetBySubmit 按客户端提交标识只读核对任务是否已创建，用于网络不确定时恢复。
func (h *GenerationJobHandler) GetBySubmit(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	job, err := h.service.GetBySubmitID(session.ID, c.Param("submitId"))
	if err != nil {
		abortJobError(c, err)
		return
	}
	response.OK(c, job)
}

// Get 查询单个任务状态。
func (h *GenerationJobHandler) Get(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	job, err := h.service.Get(session.ID, c.Param("id"))
	if err != nil {
		abortJobError(c, err)
		return
	}
	response.OK(c, job)
}

// List 查询当前用户最近的生成任务。
func (h *GenerationJobHandler) List(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	jobs, err := h.service.List(session.ID, atoiDefault(c.Query("limit"), 50))
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"jobs": jobs})
}

// Cancel 取消任务。
func (h *GenerationJobHandler) Cancel(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	job, err := h.service.Cancel(session.ID, c.Param("id"))
	if err != nil {
		abortJobError(c, err)
		return
	}
	response.OK(c, job)
}

// Estimate 预估一次 Midjourney II 文生图的平台点数（不扣点、不建任务）。
func (h *GenerationJobHandler) Estimate(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		UserModelID  string `json:"userModelId"`
		CredentialID string `json:"credentialId"`
		ModelName    string `json:"modelName"`
		Prompt       string `json:"prompt"`
		Speed        string `json:"speed"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求体格式错误")
		return
	}
	view, err := h.service.EstimateMidjourneyImage(service.EstimateMidjourneyInput{
		PricingVersion: strings.TrimSpace(c.GetHeader("X-Canvas-Pricing-Version")),
		UserID:         session.ID,
		UserRole:       session.Role,
		UserModelID:    input.UserModelID,
		CredentialID:   input.CredentialID,
		ModelName:      input.ModelName,
		Prompt:         input.Prompt,
		MidjourneyMode: input.Speed,
	})
	if err != nil {
		abortJobError(c, err)
		return
	}
	response.OK(c, view)
}

// ReadSettings 读取管理员配置的队列参数。
func (h *GenerationJobHandler) ReadSettings(c *gin.Context) {
	response.OK(c, h.settings.Read())
}

// SaveSettings 保存队列参数，保存后立即生效。
func (h *GenerationJobHandler) SaveSettings(c *gin.Context) {
	var input service.GenerationJobSettings
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求体格式错误")
		return
	}
	settings, err := h.settings.Write(input)
	if err != nil {
		response.Abort(c, 400, 400, err.Error())
		return
	}
	response.OK(c, settings)
}

// jobHeaderAllowList 是任务请求允许从浏览器带过来的头。
//
// 生成请求只保留内容协商与协议鉴权头；托管渠道的真实 key 由服务端按 credential 注入。
// 浏览器使用托管占位符，BYOK 仅支持绑定 MOAI 账号；cookie 等会话头不落库。
var jobHeaderAllowList = map[string]bool{
	"content-type":   true,
	"accept":         true,
	"authorization":  true,
	"x-goog-api-key": true,
	"x-api-key":      true,
}

// filterJobHeaders 只保留白名单内的请求头，其余一概丢弃（含 cookie、referer 等）。
func filterJobHeaders(source http.Header) http.Header {
	out := make(http.Header, len(source))
	for key, values := range source {
		if !jobHeaderAllowList[strings.ToLower(key)] {
			continue
		}
		for _, value := range values {
			out.Add(key, value)
		}
	}
	return out
}

// abortJobError 把业务错误翻译成对应状态码。
func abortJobError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, service.ErrPricingChanged), errors.Is(err, service.ErrBillingChanged):
		response.Abort(c, 412, 412, err.Error())
	case errors.Is(err, service.ErrInsufficientCredit):
		response.Abort(c, 402, 402, err.Error())
	case errors.Is(err, service.ErrUserModelRequired),
		errors.Is(err, service.ErrUserModelUnavailable),
		errors.Is(err, service.ErrUserModelMismatch),
		errors.Is(err, service.ErrModelUnidentifiable):
		response.Abort(c, 403, 403, err.Error())
	case errors.Is(err, service.ErrJobInvalid), errors.Is(err, service.ErrInvalidBillingSeconds):
		response.Abort(c, 400, 400, err.Error())
	case errors.Is(err, service.ErrJobTooManyPending):
		response.Abort(c, 429, 429, err.Error())
	case errors.Is(err, service.ErrJobNotFound):
		response.Abort(c, 404, 404, err.Error())
	case errors.Is(err, service.ErrIdempotencyNotFound):
		response.Abort(c, 404, 404, err.Error())
	case errors.Is(err, service.ErrIdempotencyConflict), errors.Is(err, service.ErrIdempotencyInProgress):
		response.Abort(c, 409, 409, err.Error())
	case errors.Is(err, service.ErrIdempotencyExpired):
		response.Abort(c, 410, 410, err.Error())
	case errors.Is(err, service.ErrJobNotOwner):
		response.Abort(c, 403, 403, err.Error())
	default:
		response.Fail(c, 500, err.Error())
	}
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// resolveSubmitID 同时接受请求头与查询参数；两者都出现时必须一致，避免客户端以为用了 B、服务端却静默按 A 幂等。
func resolveSubmitID(header, query string) (submitID string, consistent bool) {
	header = strings.TrimSpace(header)
	query = strings.TrimSpace(query)
	if header != "" && query != "" && header != query {
		return "", false
	}
	return firstNonEmpty(header, query), true
}
