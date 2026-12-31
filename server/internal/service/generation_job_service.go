package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/mediapayload"
	"github.com/isologue/fcwx/server/internal/model"
)

const (
	// 单个生成响应最多缓存 64 MiB：任务创建响应很小，同步媒体（音频/图片）也远小于此值。
	maxJobResponseBytes = 64 << 20
	// 一次提交的请求体上限，含 multipart 参考图/视频。
	maxJobRequestBodyBytes = 192 << 20
)

var (
	ErrJobNotFound  = errors.New("生成任务不存在")
	ErrJobNotOwner  = errors.New("无权访问该生成任务")
	ErrJobCancelled = errors.New("生成任务已取消")
	ErrJobInvalid   = errors.New("生成任务参数无效")
	// ErrJobTooManyPending 表示该用户未结束的任务数已达上限。
	ErrJobTooManyPending = errors.New("生成任务排队已满")
)

// GenerationJobService 是「后端持有生成任务」的执行器。
//
// 非流式生成（图片 / 视频 / 音频 / 可编辑文件）全部改为：浏览器只提交请求参数，
// 由服务端建任务、扣点、调上游、轮询异步任务、把结果转存到本站存储、写调用日志、结算点数。
// 浏览器切页 / 刷新 / 关闭都不会中断任务，重新进来只需按 jobId 查进度。
type GenerationJobService struct {
	db       *gorm.DB
	settings *GenerationJobSettingsService
	credits  *CreditService
	proxy    *ProxyService
	imports  *ImportService
	storage  *StorageService
	logs     *AiCallLogService
	wallet   *WalletService

	wake chan struct{}
	once sync.Once

	mu       sync.Mutex
	running  int
	perUser  map[string]int
	cancels  map[string]context.CancelFunc
	stopping bool
	// startJob 仅用于调度测试替换真实执行协程，避免 runJob 快速结算破坏“认领结果”断言；生产为 nil。
	startJob func(ctx context.Context, cancel context.CancelFunc, jobID, userID string, settings GenerationJobSettings)
	// recordCallLog 仅用于测试捕获生成任务调用日志入参；生产为 nil，使用 logs.Record。
	recordCallLog func(RecordAiCallInput) error
}

func NewGenerationJobService(db *gorm.DB, settings *GenerationJobSettingsService, credits *CreditService, proxy *ProxyService, imports *ImportService, storage *StorageService, logs *AiCallLogService, wallet *WalletService) *GenerationJobService {
	return &GenerationJobService{
		db:       db,
		settings: settings,
		credits:  credits,
		proxy:    proxy,
		imports:  imports,
		storage:  storage,
		logs:     logs,
		wallet:   wallet,
		wake:     make(chan struct{}, 1),
		perUser:  map[string]int{},
		cancels:  map[string]context.CancelFunc{},
	}
}

// CreateGenerationJobInput 是一次提交给服务端的生成请求。
//
// TargetURL / Method / Header / Body 由前端按既有协议拼好，服务端原样重放，
// 因此新增协议不需要在服务端重新实现一遍请求体构造。
var ErrBillingChanged = errors.New("付款方式或金额已变化，请确认最新预估后重试，本次未扣点")

type CreateGenerationJobInput struct {
	BillingConfirmation *GenerationEstimateView
	PricingVersion      string
	UserID              string
	UserRole            string
	Kind                string
	Model               string
	TargetURL           string
	Method              string
	Header              http.Header
	Body                []byte
	ContentType         string
	CredentialID        string
	UserModelID         string
	RequestParams       string
	// MidjourneyMode 仅原生 Midjourney 使用：relax / fast；空按 relax，其它协议不能传 fast。
	MidjourneyMode string
	// SubmitID 是前端一次提交的幂等键（为空表示旧客户端，不启用幂等）。
	SubmitID string
}

// GenerationJobView 是返回给前端的任务视图，不含上游地址与密钥线索。
type GenerationJobView struct {
	ID           string          `json:"id"`
	Kind         string          `json:"kind"`
	Model        string          `json:"model"`
	Status       string          `json:"status"`
	Stage        string          `json:"stage"`
	Progress     int             `json:"progress"`
	ResultKind   string          `json:"resultKind"`
	Result       json.RawMessage `json:"result"`
	StorageKeys  json.RawMessage `json:"storageKeys"`
	ErrorMessage string          `json:"errorMessage"`
	// ReviewTaskID 仅 REQUIRES_REVIEW 失败任务返回：保留上游任务号，供用户联系管理员核对。
	ReviewTaskID string `json:"reviewTaskId,omitempty"`
	// BYOK 标记这次生成走的是用户自己的 MOAI 额度，不扣平台点数。
	BYOK bool `json:"byok"`
	// PlatformCharged 以建任务事务的实际扣点结果为准，供主动取消前提示。
	PlatformCharged bool `json:"platformCharged"`
	// MidjourneyMode 仅原生 MJ 任务返回：relax / fast；动作任务继承源任务。
	MidjourneyMode string `json:"midjourneyMode,omitempty"`
	// SubmitID 是本次提交的幂等键；旧任务为空。
	SubmitID   string     `json:"submitId,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
	FinishedAt *time.Time `json:"finishedAt"`
}

// GenerationJobItem 是转存到本站存储后的一条产物。
type GenerationJobItem struct {
	StorageKey string `json:"storageKey"`
	Bytes      int64  `json:"bytes"`
	MimeType   string `json:"mimeType"`
	Width      int    `json:"width,omitempty"`
	Height     int    `json:"height,omitempty"`
	URL        string `json:"url,omitempty"`
	// Role 区分主文件与附带压缩包（文件生成用）。
	Role string `json:"role,omitempty"`
}

// Create 扣点并落一条排队中的生成任务。
func (s *GenerationJobService) Create(input CreateGenerationJobInput) (*GenerationJobView, error) {
	if input.UserID == "" {
		return nil, errors.New("请先登录")
	}
	kind := strings.TrimSpace(input.Kind)
	if kind != model.JobKindImage && kind != model.JobKindVideo && kind != model.JobKindAudio && kind != model.JobKindFile {
		return nil, fmt.Errorf("%w: 不支持的生成类型", ErrJobInvalid)
	}
	method := strings.ToUpper(strings.TrimSpace(input.Method))
	if method == "" {
		method = http.MethodPost
	}
	if method != http.MethodPost && method != http.MethodPut {
		return nil, fmt.Errorf("%w: 只支持提交类请求", ErrJobInvalid)
	}
	if _, ok := ParseRemoteMediaURL(strings.TrimSpace(input.TargetURL)); !ok {
		return nil, fmt.Errorf("%w: 上游地址无效", ErrJobInvalid)
	}
	if len(input.Body) > maxJobRequestBodyBytes {
		return nil, fmt.Errorf("%w: 请求体超过 %d MiB", ErrJobInvalid, maxJobRequestBodyBytes>>20)
	}
	requestedMode, modeErr := normalizeRequestedMidjourneyMode(input.MidjourneyMode)
	if modeErr != nil {
		return nil, modeErr
	}
	settings := s.settings.Read()
	submitID := strings.TrimSpace(input.SubmitID)
	now := time.Now()
	if err := validateSubmitID(submitID, now, settings.RetentionDays); err != nil {
		return nil, err
	}
	submitExpiresAt := now.Add(time.Duration(settings.RetentionDays) * 24 * time.Hour)
	submitIssuedAt := now
	if submitID != "" {
		if issuedAt, ok := submitIDIssuedAt(submitID); ok {
			// 幂等记录从 submitId 签发时开始计算保留期，不能因为延迟首次提交而变相延长。
			submitExpiresAt = issuedAt.Add(time.Duration(settings.RetentionDays) * 24 * time.Hour)
			submitIssuedAt = issuedAt
			// 清理水位防止管理员调大保留期后，已经清理掉的旧 submitId 被当成新提交。
			cleaned, err := s.submitIDWasCleaned(issuedAt)
			if err != nil {
				return nil, err
			}
			if cleaned {
				return nil, ErrIdempotencyExpired
			}
		}
	}

	// 扣点在入队前完成：余额不足直接返回 402，不占用队列。
	// 计费参数由服务端从请求体里自己解析，不信前端传值，否则可以伪造参数少扣点数。
	apiFormat := ""
	if input.CredentialID != "" {
		if format, formatErr := s.proxy.CredentialAPIFormat(input.CredentialID); formatErr == nil {
			apiFormat = format
		}
	}
	// Midjourney 动作任务（MJ Proxy 的放大/变体，或原生异步协议的 actions）只带 taskId + 动作 ID：
	// 先把渠道、目标地址和计价模型/提示词对齐到真正生成这张图的源任务（按当前用户 + taskId 查）。
	// 这样多候选渠道不会把动作打到别的渠道，也拿不到别人账号的任务；动作请求体里即使被塞了
	// prompt/model 也不采信，只认源任务建任务时由服务端记下的模型与 prompt。
	var mjActionPrompt, mjSourceModel string
	var nativeMidjourneyAction bool
	var nativeMidjourneyImagine bool
	var nativeActionOperation string
	midjourneyMode := ""
	if isMidjourneyNativeActionURL(input.TargetURL) {
		taskID, actionID, parseErr := parseNativeMidjourneyActionBody(input.Body)
		if parseErr != nil {
			return nil, parseErr
		}
		source, prompt, sourceErr := s.midjourneyActionSource(input.UserID, input.Body)
		if sourceErr != nil {
			return nil, sourceErr
		}
		_ = taskID
		format, formatErr := s.proxy.CredentialAPIFormat(source.CredentialID)
		if formatErr != nil || !IsMidjourneyNativeFormat(format) {
			return nil, fmt.Errorf("%w: 源任务的渠道协议不是 Midjourney 原生协议，无法执行动作", ErrJobInvalid)
		}
		if !mediapayload.IsMidjourneyNativeURL(source.TargetURL) {
			return nil, fmt.Errorf("%w: 源任务的上游地址不是 Midjourney 原生异步接口，无法执行动作", ErrJobInvalid)
		}
		operation, ok := midjourneyNativeActionOperation(source.ResultJSON, actionID)
		if !ok {
			return nil, fmt.Errorf("%w: 动作按钮无效或不属于源任务，请重新生成后再操作", ErrJobInvalid)
		}
		if source.Status != model.JobStatusSucceeded {
			return nil, fmt.Errorf("%w: 源任务尚未成功", ErrJobInvalid)
		}
		sourceFlags := nativeMJFlags(prompt)
		if operation == "inpaint" {
			return nil, fmt.Errorf("%w: 局部重绘需要蒙版，暂不支持此动作", ErrJobInvalid)
		}
		if (operation == "upscale_4k" || operation == "enhance") && sourceFlags.version != "9" {
			return nil, fmt.Errorf("%w: 此动作仅适用于 V9", ErrJobInvalid)
		}
		if operation == "enhance" && !sourceFlags.draft {
			return nil, fmt.Errorf("%w: 增强仅适用于草稿任务", ErrJobInvalid)
		}
		actionURL := midjourneyNativeActionURLFromSource(source.TargetURL, source.UpstreamTaskID)
		if actionURL == "" {
			return nil, fmt.Errorf("%w: 源任务缺少上游任务号，无法执行动作", ErrJobInvalid)
		}
		mjSourceModel = strings.TrimSpace(source.Model)
		if mjSourceModel == "" {
			return nil, fmt.Errorf("%w: 源任务缺少模型信息，无法执行动作", ErrJobInvalid)
		}
		input.CredentialID = source.CredentialID
		input.Model = source.Model
		input.TargetURL = actionURL
		input.Body = nativeMidjourneyActionBody(actionID)
		input.ContentType = "application/json"
		apiFormat = format
		mjActionPrompt = prompt
		nativeActionOperation = operation
		nativeMidjourneyAction = true
		// 动作任务继承源任务速度；客户端对动作传入的 speed 不采信。
		midjourneyMode = normalizeMidjourneyMode(source.MidjourneyMode)
	} else if isMidjourneyActionURL(input.TargetURL) {
		source, prompt, sourceErr := s.midjourneyActionSource(input.UserID, input.Body)
		if sourceErr != nil {
			return nil, sourceErr
		}
		mjSourceModel = strings.TrimSpace(source.Model)
		if mjSourceModel == "" {
			return nil, fmt.Errorf("%w: 源任务缺少模型信息，无法执行动作", ErrJobInvalid)
		}
		actionURL := midjourneyActionURLFromSource(source.TargetURL)
		if actionURL == "" {
			return nil, fmt.Errorf("%w: 源任务的上游地址无效，无法执行动作", ErrJobInvalid)
		}
		format, formatErr := s.proxy.CredentialAPIFormat(source.CredentialID)
		if formatErr != nil {
			return nil, fmt.Errorf("%w: 源任务对应的渠道不可用", ErrJobInvalid)
		}
		if !IsMidjourneyIIFormat(format) {
			return nil, fmt.Errorf("%w: 源任务的渠道协议已变更，无法执行动作", ErrJobInvalid)
		}
		input.CredentialID = source.CredentialID
		input.Model = source.Model
		input.TargetURL = actionURL
		apiFormat = format
		mjActionPrompt = prompt
	} else if IsMidjourneyNativeFormat(apiFormat) {
		// 原生异步协议的文生图/垫图：仅保留允许的创建字段，V9 请求完整动作。
		if !IsMidjourneyNativeImagineURL(input.TargetURL) {
			return nil, fmt.Errorf("%w: Midjourney 原生协议只支持任务创建与动作接口", ErrJobInvalid)
		}
		body, prompt, normalizeErr := normalizeNativeMidjourneyImagineBody(input.Body, requestedMode)
		if normalizeErr != nil {
			return nil, normalizeErr
		}
		input.Body = body
		input.ContentType = "application/json"
		mjActionPrompt = prompt
		nativeMidjourneyImagine = true
		midjourneyMode = requestedMode
	}
	// 非原生协议（含 MJ II / 其它）不支持 Fast；传了 fast 直接拒绝，不能按 Relax 计费却让上游高速执行。
	if !nativeMidjourneyAction && !nativeMidjourneyImagine && requestedMode == "fast" {
		return nil, fmt.Errorf("%w: 仅 Midjourney 原生协议支持 Fast 模式", ErrJobInvalid)
	}
	// 渠道协议与目标接口必须一致（动作任务已在上面回源到源协议/源地址后再校验），
	// 不能只信前端按协议拼 URL；否则 OpenAI/Gemini 密钥可能被用来访问 MJ 专用接口。
	if protocolErr := validateGenerationProtocolTarget(apiFormat, input.TargetURL); protocolErr != nil {
		return nil, protocolErr
	}
	if IsGrokFormat(apiFormat) {
		if kind != model.JobKindImage {
			return nil, fmt.Errorf("%w: Grok 协议仅支持图片生成", ErrJobInvalid)
		}
		if grokErr := validateGrokImageBody(input.Body, input.TargetURL); grokErr != nil {
			return nil, grokErr
		}
	}
	billing, billingErr := ParseBillingParams(input.TargetURL, input.ContentType, apiFormat, input.Body)
	if billingErr != nil {
		// 时长/模型自相矛盾或非法：拒绝提交，不能按兜底值扣点。
		return nil, fmt.Errorf("%w: %s", ErrJobInvalid, billingErr.Error())
	}
	// MJ Proxy 动作的计费模型必须固定为源模型：请求体里的 model 不能参与候选校验与计价
	// （否则可拿同一密钥下的便宜模型用户模型来给动作少扣点）；带了不同模型直接拒绝。
	if isMidjourneyActionURL(input.TargetURL) {
		if requested := strings.TrimSpace(billing.Model); requested != "" && !strings.EqualFold(requested, mjSourceModel) {
			return nil, fmt.Errorf("%w: 动作请求的模型与源任务不一致", ErrJobInvalid)
		}
		billing.Model = mjSourceModel
	}
	if nativeMidjourneyAction {
		// 原生动作：内部模型固定为源任务模型；上游 model 固定 midjourney。
		// 操作必须来自源任务按钮；V9 变体/重抽和高级编辑按源提示词与实际操作定价，不能信客户端自报。
		billing.Model = mjSourceModel
		billing.ImageContext = true
		billing.Qualities = midjourneyNativeActionCandidatesForPrompt(nativeActionOperation, mjActionPrompt)
	}
	if nativeMidjourneyImagine {
		// 原生文生图：请求体 model 固定 midjourney（上游协议要求），内部模型名仍是所选渠道模型，
		// 用于候选校验、定价与调用日志；不能用上游固定名去校验候选。
		requested := strings.TrimSpace(input.Model)
		if requested == "" {
			return nil, fmt.Errorf("%w: 缺少模型信息", ErrJobInvalid)
		}
		billing.Model = requested
	}
	if billing.Model == "" {
		billing.Model = strings.TrimSpace(input.Model)
	}
	// 动作任务按源任务提示词的档位计价；源任务没记到 prompt 时按基础价。
	if isMidjourneyActionURL(input.TargetURL) || nativeMidjourneyAction {
		billing.ImageContext = true
		billing.Qualities = nil
		if nativeMidjourneyAction {
			billing.Qualities = midjourneyNativeActionCandidatesForPrompt(nativeActionOperation, mjActionPrompt)
		} else if mjActionPrompt != "" {
			billing.Qualities = MidjourneyBillingCandidates(mjActionPrompt)
		}
	}
	headers := sanitizeRequestHeader(input.Header)
	headersRaw, _ := json.Marshal(headers)
	// RequestParams 是前端给的调用日志参数（JSON 文本），解析失败就当没有。
	var paramsRaw []byte
	if text := strings.TrimSpace(input.RequestParams); text != "" && json.Valid([]byte(text)) {
		paramsRaw = []byte(text)
	}
	// MJ 档位由真实请求体里的 prompt 决定：记录服务端解析出的 prompt，
	// 供后续动作任务按源任务档位计价。动作任务的 prompt 只认源任务。
	if IsMidjourneyIIFormat(apiFormat) || IsMidjourneyNativeFormat(apiFormat) {
		prompt := midjourneyPromptFromBody(input.Body)
		if isMidjourneyActionURL(input.TargetURL) || nativeMidjourneyAction {
			prompt = mjActionPrompt
			if nativeMidjourneyAction {
				prompt = midjourneyNativeV9ChildPrompt(nativeActionOperation, prompt)
			}
		}
		if prompt != "" {
			paramsRaw = withMidjourneyPrompt(paramsRaw, prompt)
		}
		if IsMidjourneyNativeFormat(apiFormat) {
			// 原生协议以实际发往上游的请求体为准补全 model/mode/prompt（动作补 action），
			// 不能用客户端 requestParams 里的旧值；成功/失败日志共用这里落库的 request_params。
			paramsRaw = withNativeMidjourneyLogParams(paramsRaw, input.Body, midjourneyMode)
		}
	}
	// 请求指纹不直接用原始 multipart bytes / boundary：FormData 每次序列化 boundary 都不同，
	// 重试若照原始字节算指纹会被误判为“同键不同请求”。multipart 解析为字段与文件内容 SHA 后再算。
	fingerprintHeaders := headers.Clone()
	fingerprintHeaders.Del("Content-Type")
	fingerprintHeadersRaw, _ := json.Marshal(fingerprintHeaders)
	fingerprintBodyDigest, fingerprintContentType := generationBodyFingerprint(input.Body, input.ContentType)
	fingerprint := generationRequestFingerprint(generationRequestFingerprintInput{
		Kind:           kind,
		Model:          billing.Model,
		TargetURL:      strings.TrimSpace(input.TargetURL),
		Method:         method,
		ContentType:    fingerprintContentType,
		Headers:        fingerprintHeadersRaw,
		BodySHA256:     fingerprintBodyDigest,
		CredentialID:   input.CredentialID,
		UserModelID:    input.UserModelID,
		MidjourneyMode: midjourneyMode,
		RequestParams:  string(paramsRaw),
	})
	// 幂等检查放在所有请求规范化之后、未结束任务上限和扣点之前：
	// 同一提交重放即使当前余额/排队/绑定状态变化，也应直接返回原任务，而不是拒绝或再扣一次。
	if existing, err := s.findIdempotentJob(input.UserID, submitID, fingerprint, now); err != nil {
		return nil, err
	} else if existing != nil {
		return existing, nil
	}
	// 未结束任务上限：只限制「往队列里塞」，防止单用户把表撑大、把别人任务饿死。
	// 放在幂等检查之后：同键重放返回原任务，不占新名额。
	var pending int64
	if err := s.db.Model(&model.GenerationJob{}).
		Where("user_id = ? AND status IN ?", input.UserID, []string{model.JobStatusQueued, model.JobStatusRunning}).
		Count(&pending).Error; err != nil {
		return nil, err
	}
	if settings.MaxPendingPerUser > 0 && pending >= int64(settings.MaxPendingPerUser) {
		return nil, fmt.Errorf("%w: 你还有 %d 个任务未结束，超过上限 %d，请等它们完成后再提交", ErrJobTooManyPending, pending, settings.MaxPendingPerUser)
	}
	// BYOK：用户绑定了自己的 MOAI 账号且渠道属于同一条中转时，用他自己的额度，
	// 不扣平台点数。路由在提交时就定下来并随任务落库，执行阶段不再变。
	var byokBindingID string
	var byokGroups []string
	if s.wallet != nil {
		if route, applicable, planErr := s.wallet.Plan(input.UserID, input.CredentialID, billing.Model); applicable {
			if planErr != nil {
				return nil, planErr
			}
			byokBindingID, byokGroups = route.BindingID, route.Groups
		} else if planErr != nil {
			return nil, planErr
		}
	}
	if input.BillingConfirmation != nil && input.BillingConfirmation.Byok != (byokBindingID != "") {
		return nil, ErrBillingChanged
	}
	requestID := newID()
	capability := GenerationCapability(input.TargetURL, billing.ImageContext, input.Body)
	if capability == "" {
		capability = kind
	}
	charger := ChargeForGenerationInput{
		Capability:     capability,
		PricingVersion: input.PricingVersion,
		UserID:         input.UserID,
		Role:           input.UserRole,
		CredentialID:   input.CredentialID,
		ModelName:      billing.Model,
		UserModelID:    input.UserModelID,
		Seconds:        billing.Seconds,
		ImageContext:   billing.ImageContext,
		VideoContext:   billing.VideoContext,
		Qualities:      billing.Qualities,
		RequestID:      requestID,
		MidjourneyMode: midjourneyMode,
		// BYOK 仍是生成写请求，校验用户模型和候选后才豁免平台扣点。
		BillableWrite: true,
		SkipCharge:    byokBindingID != "",
	}

	job := model.GenerationJob{
		ID:              newID(),
		UserID:          input.UserID,
		UserRole:        input.UserRole,
		Kind:            kind,
		Model:           billing.Model,
		Status:          model.JobStatusQueued,
		Stage:           model.JobStageQueued,
		TargetURL:       strings.TrimSpace(input.TargetURL),
		Method:          method,
		HeadersJSON:     headersRaw,
		BodyBytes:       input.Body,
		ContentType:     strings.TrimSpace(input.ContentType),
		CredentialID:    input.CredentialID,
		UserModelID:     input.UserModelID,
		ChargeRequestID: requestID,
		RequestParams:   paramsRaw,
		BYOKBindingID:   byokBindingID,
		MidjourneyMode:  midjourneyMode,
		SubmitID:        submitID,
	}
	// byok_groups 是 jsonb 列，必须按 JSON 写入，不能当 Postgres 数组。
	if len(byokGroups) > 0 {
		if raw, err := json.Marshal(byokGroups); err == nil {
			job.BYOKGroups = raw
		}
	}
	// 扣点流水、余额更新、任务入队与幂等占位放在同一个事务里。
	// 分开写时，进程若在「已扣点、未入队」之间退出，重启后没有任务可恢复，
	// 用户却已经少了点数，而且这笔消费没有关联任务可供补偿。
	if err := s.db.Transaction(func(tx *gorm.DB) error {
		if submitID != "" {
			record := model.GenerationJobIdempotency{
				UserID:      input.UserID,
				SubmitID:    submitID,
				Fingerprint: fingerprint,
				JobID:       job.ID,
				CreatedAt:   submitIssuedAt,
				ExpiresAt:   submitExpiresAt,
			}
			inserted, err := insertIdempotencyRecord(tx, &record)
			if err != nil {
				return err
			}
			if !inserted {
				return errIdempotencyAlreadyExists
			}
		}
		charge, err := s.credits.ChargeForGenerationInTx(tx, charger)
		if err != nil {
			return err
		}
		if input.BillingConfirmation != nil && input.BillingConfirmation.Points != CentsToCredits(charge.Cost) {
			return ErrBillingChanged
		}
		job.ChargeSkipped = charge.Skipped
		return tx.Create(&job).Error
	}); err != nil {
		if errors.Is(err, errIdempotencyAlreadyExists) {
			return s.resolveIdempotentConflict(input.UserID, submitID, fingerprint, time.Now())
		}
		return nil, err
	}
	s.kick()
	view := jobView(&job)
	return &view, nil
}

// midjourneyActionSource 定位 MJ 动作任务对应的源任务（只按当前用户 + 上游任务号查）。
// 返回源任务与源提示词。找不到时返回 ErrJobInvalid：动作必须挂在本人已有的任务上，
// 渠道、目标地址与计价档位都以源任务为准。
func (s *GenerationJobService) midjourneyActionSource(userID string, body []byte) (*model.GenerationJob, string, error) {
	var payload struct {
		TaskID string `json:"taskId"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, "", fmt.Errorf("%w: 动作请求格式错误", ErrJobInvalid)
	}
	taskID := strings.TrimSpace(payload.TaskID)
	if taskID == "" {
		return nil, "", fmt.Errorf("%w: 缺少 Midjourney 任务 ID", ErrJobInvalid)
	}
	var rows []model.GenerationJob
	if err := s.db.Where("user_id = ? AND upstream_task_id = ? AND kind = ?", userID, taskID, model.JobKindImage).
		Order("created_at DESC").Limit(1).Find(&rows).Error; err != nil {
		return nil, "", err
	}
	if len(rows) == 0 {
		return nil, "", fmt.Errorf("%w: 找不到对应的 Midjourney 任务，请重新生成后再操作", ErrJobInvalid)
	}
	source := rows[0]
	if !strings.Contains(strings.ToLower(source.TargetURL), "/mj/submit/") && !mediapayload.IsMidjourneyNativeURL(source.TargetURL) {
		return nil, "", fmt.Errorf("%w: 该任务不支持 Midjourney 动作", ErrJobInvalid)
	}
	prompt := ""
	var params map[string]any
	if err := json.Unmarshal(source.RequestParams, &params); err == nil {
		prompt, _ = params["prompt"].(string)
	}
	if strings.TrimSpace(prompt) == "" {
		prompt = midjourneyPromptFromBody(source.BodyBytes)
	}
	return &source, strings.TrimSpace(prompt), nil
}

// Get 读取某个用户自己的任务。
func (s *GenerationJobService) Get(userID, jobID string) (*GenerationJobView, error) {
	job, err := s.loadView(jobID)
	if err != nil {
		return nil, err
	}
	if job.UserID != userID {
		return nil, ErrJobNotOwner
	}
	view := jobView(job)
	return &view, nil
}

// List 返回当前用户最近的生成任务。
func (s *GenerationJobService) List(userID string, limit int) ([]GenerationJobView, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var jobs []model.GenerationJob
	if err := s.db.Select(jobViewColumns).Where("user_id = ?", userID).Order("created_at DESC").Limit(limit).Find(&jobs).Error; err != nil {
		return nil, err
	}
	views := make([]GenerationJobView, 0, len(jobs))
	for index := range jobs {
		views = append(views, jobView(&jobs[index]))
	}
	return views, nil
}

// Cancel 取消排队或执行中的任务：用户主动停止不退点，消费保留并标记已结算（只有 failed/自动超时才退款）。
// 这里必须用 load 读完整行：finish 结算依赖 charge_request_id / charge_skipped，
// 用列裁剪的 loadView 会读到空串，导致取消后无法正确标记消费已结算。取消是低频操作，可接受。
func (s *GenerationJobService) Cancel(userID, jobID string) (*GenerationJobView, error) {
	job, err := s.load(jobID)
	if err != nil {
		return nil, err
	}
	if job.UserID != userID {
		return nil, ErrJobNotOwner
	}
	switch job.Status {
	case model.JobStatusSucceeded, model.JobStatusFailed, model.JobStatusCancelled:
		view := jobView(job)
		return &view, nil
	}
	cancelMessage := "已取消，点数不予退回"
	// 先持久化取消意图，再中断执行上下文：取消结算事务失败或调度器刚把 queued 认领成 running 时，
	// 执行协程与重启恢复仍能识别这是用户主动停止，继续尝试 cancelled 结算（不退点），不能降级为 failed 退款。
	if err := s.db.Model(&model.GenerationJob{}).
		Where("id = ? AND status IN ?", jobID, []string{model.JobStatusQueued, model.JobStatusRunning}).
		Update("cancel_requested", true).Error; err != nil {
		return nil, err
	}
	if job.Status == model.JobStatusQueued {
		// 排队取消先尝试「status 仍是 queued」的条件更新；没命中说明调度器已认领，
		// 必须中断执行并在 running 上补 cancelled 结算，不能留给 execErr 当 failed 退款。
		if err := s.finish(job, model.JobStatusCancelled, cancelMessage, nil, model.JobStatusQueued); err != nil {
			s.cancelRunning(jobID)
			return nil, err
		}
		current, loadErr := s.loadView(jobID)
		if loadErr != nil {
			return nil, loadErr
		}
		if current.Status == model.JobStatusRunning {
			s.cancelRunning(jobID)
			if err := s.finish(job, model.JobStatusCancelled, cancelMessage, nil, model.JobStatusRunning); err != nil {
				return nil, err
			}
		} else if current.Status != model.JobStatusCancelled {
			// 已被其它路径结算成 succeeded/failed：尊重真实终态，不再动点数。
			view := jobView(current)
			return &view, nil
		}
	} else {
		// 执行中取消：先中断上下文，再把数据库里的 running 裁决成 cancelled；取消不退点。
		// 条件更新与成功结算互斥，谁先命中谁生效；结算失败时 cancel_requested 保留意图，由执行协程/重启恢复重试。
		s.cancelRunning(jobID)
		if err := s.finish(job, model.JobStatusCancelled, cancelMessage, nil, model.JobStatusRunning); err != nil {
			return nil, err
		}
	}
	updated, err := s.load(jobID)
	if err != nil {
		return nil, err
	}
	view := jobView(updated)
	return &view, nil
}

// cancelRunning 中断正在执行的任务上下文。
//
// 认领（dispatchOnce）与登记取消函数在同一把锁内完成，但队列场景下
// 取消请求可能先读到 queued 再被抢跑：条件更新没命中时走这里，
// 刚好赶在登记之前时取消函数还不存在，此时再查一次状态，
// 已执行则重试几次等它登记，避免「已 running 却取消不到」。
func (s *GenerationJobService) cancelRunning(jobID string) {
	for attempt := 0; attempt < 20; attempt++ {
		s.mu.Lock()
		cancel := s.cancels[jobID]
		s.mu.Unlock()
		if cancel != nil {
			cancel()
			return
		}
		if attempt > 0 {
			// 已经没有登记项：任务要么已结束，要么还没被认领（例如条件更新后又被置回排队）。
			// 用状态判定，避免无谓等待。
			job, err := s.loadView(jobID)
			if err != nil || job.Status != model.JobStatusRunning {
				return
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// jobViewColumns 是查询任务视图时需要的列，不含 body_bytes（可达 192 MiB）。
// 轮询、列表这些高频路径只用这些列，避免每次把整份请求体拉回来。
// 注意：需要结算/写调用日志的路径（如 Cancel、expireQueued）仍需完整记录，
// 展示列不包含 request_params_json 等执行与审计所需字段。
var jobViewColumns = []string{
	"id", "user_id", "kind", "model", "status", "stage",
	"result_kind", "result_json", "result_storage_keys", "error_message",
	"byok_binding_id", "charge_skipped", "charge_request_id", "upstream_task_id", "midjourney_mode", "submit_id", "created_at", "finished_at",
}

// jobDispatchColumns 是调度认领时需要的列，不含 body_bytes。
var jobDispatchColumns = []string{"id", "user_id"}

// load 读取任务完整记录（含请求体），仅执行器需要。
func (s *GenerationJobService) load(jobID string) (*model.GenerationJob, error) {
	var job model.GenerationJob
	if err := s.db.Where("id = ?", strings.TrimSpace(jobID)).First(&job).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrJobNotFound
		}
		return nil, err
	}
	return &job, nil
}

// loadView 读取任务但不带请求体，用于展示与取消判断。
func (s *GenerationJobService) loadView(jobID string) (*model.GenerationJob, error) {
	var job model.GenerationJob
	if err := s.db.Select(jobViewColumns).Where("id = ?", strings.TrimSpace(jobID)).First(&job).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrJobNotFound
		}
		return nil, err
	}
	return &job, nil
}

func jobView(job *model.GenerationJob) GenerationJobView {
	return GenerationJobView{
		ID:              job.ID,
		Kind:            job.Kind,
		Model:           job.Model,
		Status:          job.Status,
		Stage:           job.Stage,
		Progress:        jobProgress(job),
		ResultKind:      job.ResultKind,
		Result:          job.ResultJSON,
		StorageKeys:     job.ResultStorageKeys,
		ErrorMessage:    job.ErrorMessage,
		ReviewTaskID:    reviewTaskID(job),
		BYOK:            job.BYOKBindingID != "",
		PlatformCharged: !job.ChargeSkipped && job.ChargeRequestID != "" && job.BYOKBindingID == "",
		MidjourneyMode:  job.MidjourneyMode,
		SubmitID:        job.SubmitID,
		CreatedAt:       job.CreatedAt,
		FinishedAt:      job.FinishedAt,
	}
}

// reviewTaskID 只在 REQUIRES_REVIEW 失败任务中返回上游任务号；其它失败/成功任务不暴露上游 ID。
func reviewTaskID(job *model.GenerationJob) string {
	if job == nil || job.Status != model.JobStatusFailed {
		return ""
	}
	if !strings.Contains(job.ErrorMessage, "REQUIRES_REVIEW") {
		return ""
	}
	return strings.TrimSpace(job.UpstreamTaskID)
}

// jobProgress 把阶段换算成前端进度条用的百分比。
func jobProgress(job *model.GenerationJob) int {
	switch job.Status {
	case model.JobStatusQueued:
		return 5
	case model.JobStatusRunning:
		switch job.Stage {
		case model.JobStageRequesting:
			return 25
		case model.JobStagePolling:
			return 60
		case model.JobStageDownloading:
			return 80
		}
		return 20
	case model.JobStatusSucceeded, model.JobStatusFailed, model.JobStatusCancelled:
		return 100
	}
	return 0
}

// Start 启动执行器：先把上次进程中断的任务梳理掉，再开始调度与清理。
func (s *GenerationJobService) Start() {
	s.once.Do(func() {
		s.recoverInterrupted()
		go s.dispatchLoop()
		go s.cleanupLoop()
	})
}

// Stop 停止调度，等待在跑的任务自然结束（进程退出前调用）。
func (s *GenerationJobService) Stop() {
	s.mu.Lock()
	s.stopping = true
	for _, cancel := range s.cancels {
		cancel()
	}
	s.mu.Unlock()
}

// recoverInterrupted 处理重启时的残留任务。
//   - 已经持久化了产物键的：校验产物完整性后补成功结算，用户拿结果、点数不变；
//     产物不完整则按失败退款并清理残留（结果与扣费必须一致）；
//   - 已经拿到上游任务地址的：回到排队继续轮询，上游结果不会因为本进程重启而消失；
//   - 两者都没有（同步请求中途崩溃）：无法续作，按失败退款。
func (s *GenerationJobService) recoverInterrupted() {
	var jobs []model.GenerationJob
	if err := s.db.Where("status IN ?", []string{model.JobStatusQueued, model.JobStatusRunning}).Find(&jobs).Error; err != nil {
		log.Printf("读取待恢复生成任务失败: %v", err)
		return
	}
	// 先补做上次没删干净的产物清理：这些任务已是终态，不会被下面的扫描覆盖。
	s.retryPendingCleanup()
	settleRecoverable := make([]model.GenerationJob, 0, len(jobs))
	orphaned := make([]orphanedArtifacts, 0, len(jobs))
	deferred := make([]model.GenerationJob, 0, len(jobs))
	resumable := make([]model.GenerationJob, 0, len(jobs))
	broken := make([]model.GenerationJob, 0, len(jobs))
	for index := range jobs {
		// 已持久化取消意图的任务必须优先补 cancelled 结算（不退点），不能补成功或降级失败退款。
		if jobs[index].CancelRequested {
			job := &jobs[index]
			if err := s.finish(job, model.JobStatusCancelled, "已取消，点数不予退回", nil, model.JobStatusQueued, model.JobStatusRunning); err != nil {
				log.Printf("恢复取消任务结算失败 id=%s: %v，保持取消意图待下次启动重试", job.ID, err)
				continue
			}
			if artifacts, lookupErr := s.jobArtifactItems(job); lookupErr == nil && len(artifacts) > 0 {
				if final, loadErr := s.loadView(job.ID); loadErr == nil && (final.Status == model.JobStatusCancelled || final.Status == model.JobStatusFailed) {
					s.discardItems(job, artifacts)
				}
			}
			continue
		}

		// 产物已保存且有持久记录：优先补成功结算。
		// 这里不能按失败退款——那会变成「点数退了，结果还在」，与扣费不一致。
		// 也不能重新轮询下载：同一份结果会被再存一遍。
		if restoreResult(&jobs[index]) != nil {
			settleRecoverable = append(settleRecoverable, jobs[index])
			continue
		}
		// 产物键还没落库，但产物可能已经写进存储：user_files.job_id 是随文件同事务写入的关联。
		// 这种情况无法验证产物是否完整（没有上游结果可对照），按成功结算会变成「扣了点只交付一部分」，
		// 所以按失败退款并清理，保证「退款」与「结果」不会同时存在。
		// 也必须排在「按上游任务续跑」之前，否则续跑会把同一结果再下载保存一遍。
		artifacts, lookupErr := s.jobArtifactItems(&jobs[index])
		if lookupErr != nil {
			// 反查失败时既不能判「没有产物」（可能有产物留下，退款就成白拿），
			// 也清不掉（拿不到键），只能保持原状等下次恢复重试。
			deferred = append(deferred, jobs[index])
			continue
		}
		if len(artifacts) > 0 {
			orphaned = append(orphaned, orphanedArtifacts{job: jobs[index], items: artifacts})
			continue
		}
		if jobs[index].UpstreamTaskID != "" && jobs[index].UpstreamPollURL != "" {
			resumable = append(resumable, jobs[index])
			continue
		}
		broken = append(broken, jobs[index])
	}
	s.settleRecovered(settleRecoverable)
	s.settleOrphanedArtifacts(orphaned)
	for index := range deferred {
		log.Printf("重启反查产物失败 id=%s，保持 running 等下次启动重试", deferred[index].ID)
	}
	if len(resumable) > 0 {
		if err := s.db.Model(&model.GenerationJob{}).
			Where("id IN ?", jobIDs(resumable)).
			Updates(map[string]any{"status": model.JobStatusQueued, "stage": model.JobStagePolling, "started_at": nil, "updated_at": time.Now()}).Error; err != nil {
			log.Printf("恢复异步生成任务失败: %v", err)
		} else {
			log.Printf("已恢复 %d 个异步生成任务，继续轮询上游", len(resumable))
		}
	}
	for index := range broken {
		if err := s.finish(&broken[index], model.JobStatusFailed, "服务重启，任务已中断，点数已退回", nil); err != nil {
			log.Printf("中断任务结算失败 id=%s: %v", broken[index].ID, err)
		}
	}
	if len(broken) > 0 {
		log.Printf("已结算 %d 个被中断的生成任务", len(broken))
	}
}

// settleRecovered 重启时按持久化的产物键补成功结算。
//
// 产物齐全：结算成功，用户拿到结果、已扣点数不变（不退款）；
// 产物缺失：按失败退款并清理残留，保证「退款」与「结果」不会同时存在；
// 结算写入本身失败（数据库仍不可用）：保持 running，下次启动再试——
// 此时用户已扣点且产物可访问，状态停在 running 只是显示问题，不是资损。
func (s *GenerationJobService) settleRecovered(jobs []model.GenerationJob) {
	for index := range jobs {
		job := &jobs[index]
		result := restoreResult(job)
		if result == nil {
			continue
		}
		complete, checkErr := s.artifactsComplete(job, result.Items)
		if checkErr != nil {
			// 校验查询失败不等于产物缺失：不能退款，保持 running 等下次启动再判。
			log.Printf("重启校验产物失败 id=%s: %v，保持 running 等下次启动重试", job.ID, checkErr)
			continue
		}
		if !complete {
			log.Printf("重启恢复发现产物不完整 id=%s，按失败退款并清理残留", job.ID)
			// 先退款落终态，再清理产物：反过来一旦结算失败，会出现
			// 「产物已删、点数没退、任务还在跑」的资损。
			if err := s.finish(job, model.JobStatusFailed, "服务重启，生成结果不完整，点数已退回", nil, model.JobStatusRunning); err != nil {
				log.Printf("重启清理不完整产物时结算失败 id=%s: %v", job.ID, err)
				continue
			}
			if s.storage != nil {
				s.discardItems(job, result.Items)
				// 再按 job_id 兜底：产物键之外、同任务写入的文件也要清掉。
				// 这里反查失败只记录——主清理已按已知键完成，退款也已成事实。
				extra, lookupErr := s.jobArtifactItems(job)
				if lookupErr != nil {
					log.Printf("重启兜底反查产物失败 id=%s: %v", job.ID, lookupErr)
				} else {
					s.discardItems(job, extra)
				}
			}
			continue
		}
		if err := s.finish(job, model.JobStatusSucceeded, "", result, model.JobStatusRunning); err != nil {
			log.Printf("重启补成功结算失败 id=%s: %v，保留产物等下次启动重试", job.ID, err)
			continue
		}
		log.Printf("重启补成功结算完成 id=%s，产物保留且不退款", job.ID)
	}
}

// orphanedArtifacts 是「产物已落库、产物键没落库」的任务，连同分类阶段查到的产物。
// 产物在退款前就查好并带下来：退款后再查一次，一旦查询失败就拿不到键，会留下「已退款仍有产物」。
type orphanedArtifacts struct {
	job   model.GenerationJob
	items []GenerationJobItem
}

// settleOrphanedArtifacts 处理「产物已落库、产物键没落库」的任务。
//
// 这类任务无法确认产物是否完整，按成功结算会让用户扣了点却只拿到一部分，
// 所以退款并把该任务写过的文件全部清掉，避免退款后仍能从素材库/文件记录拿到结果。
func (s *GenerationJobService) settleOrphanedArtifacts(jobs []orphanedArtifacts) {
	for index := range jobs {
		entry := &jobs[index]
		if err := s.finish(&entry.job, model.JobStatusFailed, "服务重启，生成结果无法验证完整，点数已退回", nil, model.JobStatusRunning); err != nil {
			log.Printf("重启清理未登记产物时结算失败 id=%s: %v", entry.job.ID, err)
			continue
		}
		if s.storage != nil {
			s.discardItems(&entry.job, entry.items)
		}
		log.Printf("重启发现产物键未落库的任务 id=%s，已退款并清理残留产物", entry.job.ID)
	}
}

// jobArtifactItems 按 job_id 反查这个任务写进存储的文件。
//
// 产物键只在结算前才落库，进程恰好在「产物保存完成、产物键落库之前」崩溃时，
// 任务记录上看不到任何产物；user_files.job_id 与文件内容在同一次保存里写入，
// 崩溃后依然查得到，是这条窄窗口的兜底关联。
func (s *GenerationJobService) jobArtifactItems(job *model.GenerationJob) ([]GenerationJobItem, error) {
	var rows []struct {
		StorageKey string
		MimeType   string
		Bytes      int64
	}
	if err := s.db.Model(&model.UserFile{}).
		Select("storage_key, mime_type, bytes").
		Where("user_id = ? AND job_id = ?", job.UserID, job.ID).
		Find(&rows).Error; err != nil {
		// 查不到不等于没有：调用方必须按错误处理，不能当成「无产物」去退款。
		return nil, err
	}
	items := make([]GenerationJobItem, 0, len(rows))
	for _, row := range rows {
		role := ""
		// 文件任务要能区分主文件与压缩包，恢复后的结果才能被前端正确使用。
		if job.Kind == model.JobKindFile {
			role = "primary"
			if strings.Contains(strings.ToLower(row.MimeType), "zip") {
				role = "zip"
			}
		}
		items = append(items, GenerationJobItem{
			StorageKey: row.StorageKey,
			Bytes:      row.Bytes,
			MimeType:   row.MimeType,
			Role:       role,
		})
	}
	return items, nil
}

func jobIDs(jobs []model.GenerationJob) []string {
	ids := make([]string, 0, len(jobs))
	for index := range jobs {
		ids = append(ids, jobs[index].ID)
	}
	return ids
}

func (s *GenerationJobService) kick() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// dispatchLoop 不断把排队任务分发给执行协程，并处理排队超时与记录清理。
func (s *GenerationJobService) dispatchLoop() {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		s.mu.Lock()
		stopping := s.stopping
		s.mu.Unlock()
		if stopping {
			return
		}
		s.dispatchOnce()
		<-ticker.C
	}
}

// saturatedUsers 返回已经达到单用户并发上限的用户，调度时需要在 SQL 里先排除他们。
func saturatedUsers(perUser map[string]int, maxPerUser int) []string {
	if maxPerUser <= 0 {
		return nil
	}
	excluded := make([]string, 0, len(perUser))
	for userID, count := range perUser {
		if count >= maxPerUser {
			excluded = append(excluded, userID)
		}
	}
	return excluded
}

func (s *GenerationJobService) dispatchOnce() {
	settings := s.settings.Read()
	s.expireQueued(settings)

	s.mu.Lock()
	if s.stopping || s.running >= settings.MaxConcurrent {
		s.mu.Unlock()
		return
	}
	slots := settings.MaxConcurrent - s.running
	perUser := make(map[string]int, len(s.perUser))
	for key, value := range s.perUser {
		perUser[key] = value
	}
	s.mu.Unlock()

	// 候选窗口按「已占满单用户并发上限的任务全部排除」后取，而不是先取 slots*4 再跳过。
	// 否则前面的候选全属于某个已达上限的用户时，后面本该能跑的用户永远进不来，
	// 全站明明有空闲槽位却只跑一个任务。
	excludedUsers := saturatedUsers(perUser, settings.MaxConcurrentPerUser)
	query := s.db.Select(jobDispatchColumns).Where("status = ?", model.JobStatusQueued)
	if len(excludedUsers) > 0 {
		query = query.Where("user_id NOT IN ?", excludedUsers)
	}
	var candidates []model.GenerationJob
	if err := query.Order("created_at ASC").Limit(slots * 4).Find(&candidates).Error; err != nil {
		log.Printf("读取排队生成任务失败: %v", err)
		return
	}
	for index := range candidates {
		job := candidates[index]
		if slots <= 0 {
			break
		}
		if perUser[job.UserID] >= settings.MaxConcurrentPerUser {
			continue
		}
		// 抢占式认领：只有一个调度者，但仍用条件更新防止重复执行。
		res := s.db.Model(&model.GenerationJob{}).
			Where("id = ? AND status = ?", job.ID, model.JobStatusQueued).
			Updates(map[string]any{"status": model.JobStatusRunning, "stage": model.JobStageRequesting, "started_at": time.Now(), "updated_at": time.Now()})
		if res.Error != nil || res.RowsAffected == 0 {
			continue
		}
		job.Status = model.JobStatusRunning
		perUser[job.UserID]++
		slots--
		s.mu.Lock()
		s.running++
		s.perUser[job.UserID]++
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(settings.RunTimeoutSeconds)*time.Second)
		s.cancels[job.ID] = cancel
		s.mu.Unlock()
		start := s.startJob
		if start == nil {
			start = s.runJob
		}
		go start(ctx, cancel, job.ID, job.UserID, settings)
	}
}

// expireQueued 把排队等待超时的任务按失败结算，避免用户永远看不到结果。
// 每 2 秒就会跑一次，必须列裁剪：只读结算与写日志真正用到的列，
// 否则会反复把最大 192 MiB 的 body_bytes 拉回内存。
var queuedExpireColumns = []string{
	"id", "user_id", "kind", "model", "charge_request_id", "charge_skipped",
	"request_params_json", "created_at",
}

func (s *GenerationJobService) expireQueued(settings GenerationJobSettings) {
	deadline := time.Now().Add(-time.Duration(settings.QueueTimeoutSeconds) * time.Second)
	var expired []model.GenerationJob
	if err := s.db.Select(queuedExpireColumns).
		Where("status = ? AND created_at < ?", model.JobStatusQueued, deadline).
		Limit(50).Find(&expired).Error; err != nil {
		return
	}
	for index := range expired {
		if err := s.finish(&expired[index], model.JobStatusFailed, "队列等待超时，点数已退回", nil, model.JobStatusQueued); err != nil {
			log.Printf("排队超时任务结算失败 id=%s: %v", expired[index].ID, err)
		}
	}
}

// cleanupLoop 定期清理超过保留期的已结束任务。
func (s *GenerationJobService) cleanupLoop() {
	ticker := time.NewTicker(30 * time.Minute)
	defer ticker.Stop()
	for {
		<-ticker.C
		s.mu.Lock()
		stopping := s.stopping
		s.mu.Unlock()
		if stopping {
			return
		}
		settings := s.settings.Read()
		deadline := time.Now().Add(-time.Duration(settings.RetentionDays) * 24 * time.Hour)
		if err := s.db.Where("status IN ? AND finished_at < ?",
			[]string{model.JobStatusSucceeded, model.JobStatusFailed, model.JobStatusCancelled}, deadline).
			Delete(&model.GenerationJob{}).Error; err != nil {
			log.Printf("清理过期生成任务失败: %v", err)
		}
		// 幂等记录与任务记录使用同一个保留天数，但独立按 expires_at 清理：
		// 任务清理不能级联删掉幂等记录；旧 submitId 超过保留期后由时间戳校验拒绝。
		if err := s.cleanupExpiredIdempotency(time.Now()); err != nil {
			log.Printf("清理过期生成幂等记录失败: %v", err)
		}
	}
}

// discardItems 删除本次执行已经保存下来的产物。
//
// 只在「终态裁决确定为取消或失败」时调用：产物已经写入 user_files /
// user_resources，但任务被判为退款结束，用户不该再从素材库拿到这份内容。
// 必须在事务提交之后、确认这次裁决真的生效（而不是被别的路径抢先结算）后调用，
// 成功状态一旦提交就绝不能删，否则会把正常结果误删。
func (s *GenerationJobService) discardItems(job *model.GenerationJob, items []GenerationJobItem) bool {
	if s.storage == nil {
		return false
	}
	allDone := true
	for _, item := range items {
		key := strings.TrimSpace(item.StorageKey)
		if key == "" {
			continue
		}
		if err := s.storage.Delete(CleanupInput{UserID: job.UserID, StorageKey: key}); err != nil {
			// 删除失败不能只留日志：`cleanup_pending` 会让下次启动重试。
			log.Printf("清理已退款任务的产物失败 job=%s key=%s: %v", job.ID, key, err)
			allDone = false
			continue
		}
		log.Printf("任务取消或失败胜出，已清理已保存产物 job=%s key=%s", job.ID, key)
	}
	if allDone {
		s.clearCleanupPending(job)
	}
	return allDone
}

// clearCleanupPending 清掉「已退款、产物待清理」标记。
func (s *GenerationJobService) clearCleanupPending(job *model.GenerationJob) {
	if !job.CleanupPending {
		return
	}
	if err := s.db.Model(&model.GenerationJob{}).Where("id = ?", job.ID).
		Update("cleanup_pending", false).Error; err != nil {
		log.Printf("清除待清理标记失败 job=%s: %v", job.ID, err)
		return
	}
	job.CleanupPending = false
}

// retryPendingCleanup 重试「已退款但产物没删干净」的任务。
//
// 退款在事务里提交，产物删除在事务之外：删除失败时任务已是终态，主恢复流程只扫
// queued/running 不会再碰它，产物就长期留在素材库里（退款了还能拿到结果）。
// 这里按标记在每次启动时重试，删干净才清标记。
func (s *GenerationJobService) retryPendingCleanup() {
	if s.storage == nil {
		return
	}
	var jobs []model.GenerationJob
	if err := s.db.Where("cleanup_pending = ?", true).Find(&jobs).Error; err != nil {
		log.Printf("读取待清理产物的任务失败: %v", err)
		return
	}
	if len(jobs) == 0 {
		return
	}
	for index := range jobs {
		job := &jobs[index]
		items, err := s.jobArtifactItems(job)
		if err != nil {
			// 反查失败不等于没有残留：保留标记，下次启动再试。
			log.Printf("待清理任务反查产物失败 id=%s: %v，下次启动重试", job.ID, err)
			continue
		}
		s.discardItems(job, items)
	}
	log.Printf("已重试 %d 个任务的产物清理", len(jobs))
}

// settlePanickedJob 是 runJob panic 的收尾：取消意图优先（主动停止退 cancelled、不退点），
// 否则才按执行异常失败结算退款。结算失败时保留取消意图，后续由恢复流程补 cancelled。
func (s *GenerationJobService) settlePanickedJob(jobID string, recovered any) {
	log.Printf("生成任务执行 panic id=%s: %v", jobID, recovered)
	job, err := s.load(jobID)
	if err != nil {
		return
	}
	if job.CancelRequested {
		if err := s.finish(job, model.JobStatusCancelled, "已取消，点数不予退回", nil); err != nil {
			log.Printf("生成任务 panic 后取消结算出错 id=%s: %v，保留取消意图待恢复", jobID, err)
		}
		return
	}
	if err := s.finish(job, model.JobStatusFailed, "生成任务执行异常，点数已退回", nil); err != nil {
		log.Printf("生成任务 panic 后失败结算出错 id=%s: %v", jobID, err)
	}
}

func (s *GenerationJobService) runJob(ctx context.Context, cancel context.CancelFunc, jobID, userID string, settings GenerationJobSettings) {
	defer func() {
		cancel()
		s.mu.Lock()
		s.running--
		if s.perUser[userID] > 0 {
			s.perUser[userID]--
		}
		if s.perUser[userID] == 0 {
			delete(s.perUser, userID)
		}
		delete(s.cancels, jobID)
		s.mu.Unlock()
		if recovered := recover(); recovered != nil {
			s.settlePanickedJob(jobID, recovered)
		}
		s.kick()
	}()

	job, err := s.load(jobID)
	if err != nil {
		return
	}
	// 用户在执行前取消了任务，或取消结算尚未完成但已持久化取消意图。
	if job.Status == model.JobStatusCancelled {
		return
	}
	if job.CancelRequested {
		if err := s.finish(job, model.JobStatusCancelled, "已取消，点数不予退回", nil, model.JobStatusQueued, model.JobStatusRunning); err != nil {
			log.Printf("生成任务取消结算出错 id=%s: %v，保留任务与取消意图待恢复", jobID, err)
		}
		return
	}

	result, execErr := s.execute(ctx, job, settings)
	if execErr != nil {
		reason := jobErrorMessage(execErr)
		if ctx.Err() == context.DeadlineExceeded {
			reason = "生成超时，点数已退回"
		}
		if errors.Is(ctx.Err(), context.Canceled) {
			if current, loadErr := s.load(jobID); loadErr == nil && current.CancelRequested {
				if err := s.finish(current, model.JobStatusCancelled, "已取消，点数不予退回", nil, model.JobStatusQueued, model.JobStatusRunning); err != nil {
					log.Printf("生成任务取消结算出错 id=%s: %v，保持任务与取消意图待恢复", jobID, err)
				}
				return
			}
			reason = "任务已中断，点数已退回"
		}
		if err := s.finish(job, model.JobStatusFailed, reason, nil); err != nil {
			log.Printf("生成任务失败结算出错 id=%s: %v", jobID, err)
		}
		return
	}
	// 产物已经保存完成：先把产物键落库，再走结算。
	// 这样即使接下来结算事务因数据库错误回滚、进程又重启，重启也能凭这份持久
	// 记录校验完整性并补成功结算，而不是把任务判失败退款却留着结果。
	s.persistResult(job, result)
	// 产物已保存但执行上下文已经结束（取消或自动超时）。
	//
	// 执行中取消只调用 context cancel、不改数据库状态，所以这里必须看 ctx：
	// 只看 status 会仍然读到 running 并按成功扣费。两条判据都保留：
	// ctx 覆盖「取消已发生但状态还没落库」，status 覆盖「别的路径已裁决过」。
	//
	// 注意取消和超时在这里必须区别对待：用户取消会由 Cancel 接口先把任务落成
	// cancelled 并退点，这里不该再动；但自动执行超时不会经过任何接口，若这里
	// 只是 return，任务会永久停在 running、点数也不退。因此超时必须自己做
	// 带 expectStatus=running 的失败结算（条件更新天然幂等：取消先落库时
	// RowsAffected==0，不会再退一次点）。
	if ctxErr := ctx.Err(); ctxErr != nil {
		if needsTimeoutSettlement(ctxErr) {
			if _, loadErr := s.loadView(job.ID); loadErr == nil {
				log.Printf("生成任务在保存产物后执行超时 id=%s，按失败结算退点", job.ID)
				if err := s.finish(job, model.JobStatusFailed, "生成超时，点数已退回", nil, model.JobStatusRunning); err != nil {
					log.Printf("生成任务超时结算出错 id=%s: %v", jobID, err)
					// 失败结算事务没有确认落库：不能删产物，交给统一补偿流程退点，确认终态后才清理。
					s.settleFailedAfterSettlementError(job, result)
					return
				}
			}
			s.settleArtifactsByFinalStatus(job, result)
			return
		}
		log.Printf("生成任务在保存产物后已被取消 id=%s: %v", job.ID, ctxErr)
		current, loadErr := s.load(job.ID)
		if loadErr == nil && current.CancelRequested {
			if err := s.finish(current, model.JobStatusCancelled, "已取消，点数不予退回", nil, model.JobStatusRunning); err != nil {
				log.Printf("生成任务取消结算失败 id=%s: %v，保留产物与取消意图待恢复", job.ID, err)
				return
			}
			s.settleArtifactsByFinalStatus(current, result)
			return
		}
		// 非用户主动取消（如服务停止）才按失败补偿退点。
		s.settleArtifactsByFinalStatus(job, result)
		return
	}
	// 取消意图已持久化但在成功结算前到达：取消优先，不能结算成功。
	if current, loadErr := s.load(jobID); loadErr == nil && current.CancelRequested {
		if err := s.finish(current, model.JobStatusCancelled, "已取消，点数不予退回", nil, model.JobStatusRunning); err != nil {
			log.Printf("生成任务取消结算失败 id=%s: %v，保留产物与取消意图待恢复", job.ID, err)
			return
		}
		s.settleArtifactsByFinalStatus(current, result)
		return
	}
	if current, loadErr := s.loadView(job.ID); loadErr == nil && current.Status != model.JobStatusRunning {
		if current.Status == model.JobStatusCancelled {
			log.Printf("生成任务在结算前已被取消 id=%s，放弃成功结算", job.ID)
		}
		// 状态已被别的路径裁决成非 running（取消/失败），不能把产物留下。
		s.discardItems(job, result.Items)
		return
	}
	// 条件更新兜底：只允许把仍是 running 的任务结算成成功，避免上面两次判断
	// 与事务之间又被取消抢先。落败时按失败结算，保证点数一定退回。
	if err := s.finish(job, model.JobStatusSucceeded, "", result, model.JobStatusRunning); err != nil {
		log.Printf("生成任务成功结算出错 id=%s: %v", jobID, err)
	}
	// 复核最终状态决定产物去留：只有确认任务真的按成功结算才保留产物。
	//
	// 这里必须区分三种情况，不能笼统地「非 succeeded 就删产物」：
	//   - succeeded：正常交付，保留；
	//   - failed / cancelled：已被其它路径（取消、超时、重启恢复）落成终态（failed 退款；cancelled 不退点），产物必须清；
	//   - running：成功结算的事务失败或没生效，任务既没结算成功也没退点。
	//     此时若删产物，用户会「既拿不到结果又损失点数」，所以要先补失败结算把点数退回，
	//     确认真的落到终态之后才清理（见 settleFailedAfterSettlementError）。
	s.settleArtifactsByFinalStatus(job, result)
}

// settleArtifactsByFinalStatus 只在复核确认数据库终态为 failed/cancelled 后清理产物；
// 查不到状态或仍 running（结算事务未生效/结果未知）时保留产物并走统一失败结算补偿。
func (s *GenerationJobService) settleArtifactsByFinalStatus(job *model.GenerationJob, result *jobResult) {
	if result == nil {
		return
	}
	final, loadErr := s.loadView(job.ID)
	if loadErr != nil {
		log.Printf("生成任务复核最终状态失败 id=%s: %v，保留产物", job.ID, loadErr)
		return
	}
	switch final.Status {
	case model.JobStatusSucceeded:
		// 成功结算已提交，产物归用户。
	case model.JobStatusRunning:
		log.Printf("生成任务结算未确认生效 id=%s 仍是 running，补失败结算并退点", job.ID)
		s.settleFailedAfterSettlementError(job, result)
	default:
		log.Printf("生成任务已确认终态 %s id=%s，清理产物", final.Status, job.ID)
		s.discardItems(job, result.Items)
	}
}

// 结算补偿的重试次数与退避间隔：成功结算事务失败往往是瞬时错误（连接抖动、
// 锁冲突），补一次失败结算通常就能退点成功；间隔随尝试次数递增，避免瞬时反复打库。
const (
	settlementRetryAttempts = 3
	settlementRetryBackoff  = 200 * time.Millisecond
)

// settleFailedAfterSettlementError 在成功结算未生效时补失败结算（退点），并按终态处理产物。
//
// 成功结算的事务失败会让任务停在 running：既没交付结果，也没退点。此时删产物等于让用户
// 两头落空，所以改为按失败结算把点数退回；只有确认任务已经是 failed/cancelled 终态才清理
// 产物。多次补结算仍失败（例如数据库持续不可用）时保留产物并记录错误，至少不让人连结果都拿不到。
func (s *GenerationJobService) settleFailedAfterSettlementError(job *model.GenerationJob, result *jobResult) {
	for attempt := 1; attempt <= settlementRetryAttempts; attempt++ {
		current, loadErr := s.load(job.ID)
		if loadErr != nil {
			log.Printf("生成任务补结算前重读失败 id=%s attempt=%d: %v", job.ID, attempt, loadErr)
		} else if current.Status != model.JobStatusRunning {
			// 别的路径可能已经结算（取消抢先、重启恢复）：按实际终态处理，不再重复结算。
			if current.Status != model.JobStatusSucceeded {
				log.Printf("生成任务已由其它路径结算为 %s id=%s，清理产物", current.Status, job.ID)
				s.discardItems(job, result.Items)
			}
			return
		} else {
			settleErr := s.finish(current, model.JobStatusFailed, "生成结果结算失败，点数已退回", nil, model.JobStatusRunning)
			if settleErr != nil {
				log.Printf("生成任务补失败结算出错 id=%s attempt=%d: %v", job.ID, attempt, settleErr)
			} else {
				// finish 返回 nil 也可能是 RowsAffected==0（其它路径已裁决）：必须复核终态，
				// 只有 failed/cancelled 才清理；succeeded 保留结果；仍 running 继续重试。
				after, afterErr := s.loadView(job.ID)
				if afterErr != nil {
					log.Printf("生成任务补结算后复核失败 id=%s attempt=%d: %v，保留产物", job.ID, attempt, afterErr)
					return
				}
				if after.Status == model.JobStatusSucceeded {
					return
				}
				if after.Status != model.JobStatusRunning {
					log.Printf("生成任务补失败结算完成终态 %s id=%s attempt=%d，清理产物", after.Status, job.ID, attempt)
					s.discardItems(job, result.Items)
					return
				}
				log.Printf("生成任务补失败结算未生效 id=%s attempt=%d 仍是 running", job.ID, attempt)
			}
		}
		if attempt < settlementRetryAttempts {
			time.Sleep(settlementRetryBackoff * time.Duration(attempt))
		}
	}
	log.Printf("生成任务结算失败且补结算未成功 id=%s，保留产物待恢复（点数尚未退回）", job.ID)
}

// needsTimeoutSettlement 判断这次执行上下文结束是否属于「自动超时」。
//
// 区别对待的原因：用户取消会由 Cancel 接口先把任务落成 cancelled 并保留消费（不退点），
// 执行协程不该再结算；而自动执行超时不会经过任何接口，若不在这里补结算，
// 任务会永久停在 running、点数也不退。因此只有 DeadlineExceeded 需要结算。
func needsTimeoutSettlement(err error) bool {
	return errors.Is(err, context.DeadlineExceeded)
}

// jobErrorMessage 优先使用带中文说明的业务错误。
func jobErrorMessage(err error) string {
	if err == nil {
		return ""
	}
	var mediaErr *RemoteMediaError
	if errors.As(err, &mediaErr) {
		return mediaErr.Message
	}
	return err.Error()
}

// jobResult 是写入 generation_jobs.result_json 的内容。
type jobResult struct {
	Items []GenerationJobItem `json:"items"`
	// Raw 保留上游最终响应，文件类任务前端还要拿它做二次处理。
	Raw any `json:"raw,omitempty"`
	// ReceivedAt 是上游给出终态结果的时刻，用于把总耗时拆成「上游」和「本地转存」。
	ReceivedAt time.Time `json:"-"`
}

// resultUpdates 组装任务结果相关字段。
//
// 「结算前先落库」与 finish 共用同一份格式，保证重启恢复读到的结构与
// 成功结算写出的结构一致，不会出现一半有、一半没有。
func resultUpdates(job *model.GenerationJob, result *jobResult) map[string]any {
	updates := map[string]any{}
	if result == nil {
		return updates
	}
	if raw, err := json.Marshal(result.Items); err == nil {
		updates["result_storage_keys"] = raw
	}
	// 只有文件任务保留上游原始响应（前端还要拿地址做二次转存）；
	// 其它类型的结果已经转成本站存储，再存一份上游响应只会把表撑大。
	// Midjourney Proxy 例外：把 taskId/buttons 一起带回，前端据此展示放大、变体动作。
	stored := any(map[string]any{"items": result.Items})
	if job.Kind == model.JobKindFile && result.Raw != nil {
		stored = result.Raw
	} else if result.Raw != nil && mediapayload.IsMidjourneyNativeURL(job.TargetURL) {
		taskID, buttons := mediapayload.MidjourneyNativeActions(result.Raw)
		if taskID == "" {
			taskID = job.UpstreamTaskID
		}
		if taskID != "" || len(buttons) > 0 {
			if buttons == nil {
				buttons = []mediapayload.MidjourneyButton{}
			}
			stored = map[string]any{"items": result.Items, "mj": map[string]any{"taskId": taskID, "buttons": buttons}}
		}
	} else if result.Raw != nil && mediapayload.IsMidjourneyURL(job.TargetURL) {
		taskID, buttons := mediapayload.MidjourneyActions(result.Raw)
		if taskID == "" {
			taskID = job.UpstreamTaskID
		}
		if taskID != "" || len(buttons) > 0 {
			if buttons == nil {
				buttons = []mediapayload.MidjourneyButton{}
			}
			stored = map[string]any{"items": result.Items, "mj": map[string]any{"taskId": taskID, "buttons": buttons}}
		}
	}
	if raw, err := json.Marshal(stored); err == nil {
		updates["result_json"] = raw
		updates["result_kind"] = job.Kind
	}
	return updates
}

// persistResult 在结算之前先把产物键落库，供进程重启后补结算。
//
// 状态与产物键原本只写在同一个事务里，事务一旦因数据库错误回滚，
// 「产物已经保存」就没有任何持久记录：重启时只能把任务判失败并退款，
// 结果变成「退款了却还能拿到结果」，与扣费不一致。
// 先落库产物键，重启就能校验完整性后补成功结算（用户拿结果、点数不变）。
// 只写结果字段，不动 status 与计费；条件更新避免写到已被裁决的终态任务上。
func (s *GenerationJobService) persistResult(job *model.GenerationJob, result *jobResult) {
	if result == nil || len(result.Items) == 0 {
		return
	}
	updates := resultUpdates(job, result)
	if len(updates) == 0 {
		return
	}
	updates["updated_at"] = time.Now()
	if err := s.db.Model(&model.GenerationJob{}).
		Where("id = ? AND status IN ?", job.ID, []string{model.JobStatusQueued, model.JobStatusRunning}).
		Updates(updates).Error; err != nil {
		log.Printf("生成任务产物键落库失败 id=%s: %v", job.ID, err)
	}
}

// restoreResult 从持久化的结果字段重建 jobResult，供重启后补成功结算。
// 没有产物键时返回 nil，调用方按「无法续作」处理。
func restoreResult(job *model.GenerationJob) *jobResult {
	if len(job.ResultStorageKeys) == 0 {
		return nil
	}
	var items []GenerationJobItem
	if err := json.Unmarshal(job.ResultStorageKeys, &items); err != nil || len(items) == 0 {
		return nil
	}
	result := &jobResult{Items: items, ReceivedAt: time.Now()}
	// 文件任务的结果里还要保留上游原始响应，恢复时从 result_json 读回来。
	if job.Kind == model.JobKindFile && len(job.ResultJSON) > 0 {
		var raw any
		if err := json.Unmarshal(job.ResultJSON, &raw); err == nil {
			result.Raw = raw
		}
	}
	// Midjourney 动作信息同理：重启补结算后前端仍要能继续放大、变体。
	if (mediapayload.IsMidjourneyURL(job.TargetURL) || mediapayload.IsMidjourneyNativeURL(job.TargetURL)) && len(job.ResultJSON) > 0 {
		var stored map[string]any
		if err := json.Unmarshal(job.ResultJSON, &stored); err == nil {
			if mj, ok := stored["mj"]; ok {
				result.Raw = mj
			}
		}
	}
	return result
}

// artifactsComplete 校验持久化的产物键是否都还在存储里。
//
// 重启补成功结算前必须先确认结果真的完整：产物缺失时按成功结算，
// 会让用户扣了点却拿不到完整结果。缺失时按失败退款并清理残留，保持
// 「结果与扣费一致」——不能退款后还留着结果，也不能扣了点却把结果删掉。
func (s *GenerationJobService) artifactsComplete(job *model.GenerationJob, items []GenerationJobItem) (bool, error) {
	for _, item := range items {
		if strings.TrimSpace(item.StorageKey) == "" {
			return false, nil
		}
		var count int64
		if err := s.db.Model(&model.UserFile{}).
			Where("user_id = ? AND storage_key = ?", job.UserID, item.StorageKey).
			Count(&count).Error; err != nil {
			// 查询失败不等于产物缺失：不能据此退款，交给调用方保持 running 重试。
			return false, err
		}
		if count == 0 {
			return false, nil
		}
	}
	return true, nil
}

// finish 幂等结束一个任务：写结果、结算点数、写调用日志。
// expectStatus 非空时只终止仍处于该状态的任务，用于「排队超时」这类
// 只能作用于排队中任务、不能误杀已被其它实例领走（running）的结算。
func (s *GenerationJobService) finish(job *model.GenerationJob, status, message string, result *jobResult, expectStatus ...string) error {
	now := time.Now()
	updates := map[string]any{
		"status":        status,
		"stage":         model.JobStageDone,
		"error_message": message,
		"finished_at":   &now,
		"updated_at":    now,
	}
	for key, value := range resultUpdates(job, result) {
		updates[key] = value
	}
	// 失败会退点并清理产物，用户取消不退点但同样清理未交付产物，持久化的产物键必须一并清掉：
	// 否则重启恢复会读到「已退款但仍有产物」的过期记录，还会据此补成功结算。
	if status != model.JobStatusSucceeded {
		updates["result_storage_keys"] = nil
		updates["result_json"] = nil
		updates["result_kind"] = ""
	}
	// 退款与「待清理」标记同事务落库。产物删除发生在事务之外，删失败时任务已是终态，
	// 主恢复流程不会再扫到它，只有这个标记能让下次启动把残留清干净。
	updates["cleanup_pending"] = status != model.JobStatusSucceeded
	allowed := []string{model.JobStatusQueued, model.JobStatusRunning}
	if len(expectStatus) > 0 && expectStatus[0] != "" {
		allowed = expectStatus
	}

	// 成功与用户主动停止都保留消费并标记已结算（主动停止不退点）；
	// 只有 failed（含自动超时/上游失败）才退款。
	keepCharge := status == model.JobStatusSucceeded || status == model.JobStatusCancelled
	// 状态更新与点数结算放在同一个事务里：否则两者之间崩溃会留下
	// 「任务已是 failed 但 refunded 仍为 false」的永久漏退，且后续 finish
	// 会因 RowsAffected==0 直接返回，没有任何路径会补做。
	settledNow := false
	if err := s.db.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&model.GenerationJob{}).
			Where("id = ? AND status IN ?", job.ID, allowed).
			Updates(updates)
		if res.Error != nil {
			return res.Error
		}
		// 已经是终态说明有别的路径先结算过，不要再动点数。
		if res.RowsAffected == 0 {
			return nil
		}
		settledNow = true
		if keepCharge {
			if _, err := markChargeSettledSuccess(tx, job.UserID, job.ChargeRequestID); err != nil {
				return err
			}
			return nil
		}
		if !job.ChargeSkipped {
			// 只有失败/自动超时才退点；成功与用户主动取消都不能退款。
			if _, _, err := refundByRequestIDInTx(tx, job.UserID, job.ChargeRequestID, "生成任务失败，退回点数"); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return err
	}
	if !settledNow {
		return nil
	}
	s.writeCallLog(job, status, message, result, now)
	return nil
}

// writeCallLog 用任务 ID 作为日志 ID，重试或重启后重复写入不会产生多条。
func (s *GenerationJobService) writeCallLog(job *model.GenerationJob, status, message string, result *jobResult, finishedAt time.Time) {
	if s.logs == nil && s.recordCallLog == nil {
		return
	}
	logStatus := "success"
	if status != model.JobStatusSucceeded {
		logStatus = "failed"
	}
	var requestParams any
	if len(job.RequestParams) > 0 {
		_ = json.Unmarshal(job.RequestParams, &requestParams)
	}
	var responseResult any
	if result != nil {
		responseResult = result.Raw
		if responseResult == nil && len(result.Items) > 0 {
			responseResult = map[string]any{"items": result.Items}
		}
	}
	duration := finishedAt.Sub(job.CreatedAt).Seconds()
	// 把总耗时拆成「上游」与「本地转存」：上游从建任务算到拿到终态结果，
	// 本地是从拿到结果到落库完成。
	var upstreamDuration, localDuration float64
	if result != nil && !result.ReceivedAt.IsZero() {
		upstreamDuration = result.ReceivedAt.Sub(job.CreatedAt).Seconds()
		localDuration = finishedAt.Sub(result.ReceivedAt).Seconds()
		if localDuration < 0 {
			localDuration = 0
		}
	} else {
		// 没有拿到结果（失败、取消、超时）：时间都花在等上游，本地转存为 0。
		upstreamDuration = duration
	}
	input := RecordAiCallInput{
		ID:                             job.ID,
		UserID:                         job.UserID,
		Kind:                           job.Kind,
		Model:                          job.Model,
		APIPath:                        apiPathFromURL(job.TargetURL),
		Status:                         logStatus,
		Reason:                         fmt.Sprintf("%s generation: %s", job.Kind, job.Model),
		RequestParams:                  requestParams,
		ResponseResult:                 responseResult,
		ErrorMessage:                   message,
		DurationSeconds:                duration,
		UpstreamDurationSeconds:        upstreamDuration,
		LocalProcessingDurationSeconds: localDuration,
	}
	record := s.recordCallLog
	if record == nil {
		record = s.logs.Record
	}
	if err := record(input); err != nil {
		log.Printf("写入生成任务调用日志失败 id=%s: %v", job.ID, err)
	}
}

// execute 执行任务并返回产物。同步结果直接转存；异步任务转为轮询上游。
func (s *GenerationJobService) execute(ctx context.Context, job *model.GenerationJob, settings GenerationJobSettings) (*jobResult, error) {
	if job.UpstreamTaskID != "" && job.UpstreamPollURL != "" {
		return s.pollUpstream(ctx, job, settings)
	}

	s.setStage(job.ID, model.JobStageRequesting)
	response, err := s.doRequest(ctx, job, job.TargetURL, job.Method, job.BodyBytes)
	if err != nil {
		return nil, err
	}
	if response.Status < 200 || response.Status >= 300 {
		return nil, upstreamFailure(response)
	}

	// 同步返回的就是媒体字节（音频 speech 接口、部分图片接口）。
	// 但有的中转（如 New API 的 /mj/submit/*）会原样写回上游 JSON 却不带 application/json 头
	//（Go 的 WriteHeader 后直接写 body 会被标成 text/plain），所以这里再按响应内容兜底。
	if !responseLooksLikeJSON(response.Header.Get("Content-Type"), response.Body) {
		return s.storeInlineBytes(ctx, job, response.Body, response.Header.Get("Content-Type"), "")
	}

	payload, err := decodePayload(response.Body)
	if err != nil {
		return nil, err
	}
	if taskID, pollURL := mediapayload.CaptureTask(job.TargetURL, mustJSON(payload)); taskID != "" {
		updates := map[string]any{
			"upstream_task_id":   taskID,
			"upstream_poll_url":  pollURL,
			"upstream_poll_path": job.TargetURL,
			"stage":              model.JobStagePolling,
			"updated_at":         time.Now(),
		}
		if err := s.db.Model(&model.GenerationJob{}).Where("id = ?", job.ID).Updates(updates).Error; err != nil {
			return nil, err
		}
		job.UpstreamTaskID, job.UpstreamPollURL, job.UpstreamPollPath = taskID, pollURL, job.TargetURL
		return s.pollUpstream(ctx, job, settings)
	}
	if mediapayload.HasPayloadError(payload) && len(mediapayload.FindResultURLs(payload)) == 0 {
		return nil, errors.New(jobPayloadError(payload))
	}
	return s.collectResult(ctx, job, payload)
}

// pollUpstream 轮询上游异步任务直到终态。
func (s *GenerationJobService) pollUpstream(ctx context.Context, job *model.GenerationJob, settings GenerationJobSettings) (*jobResult, error) {
	s.setStage(job.ID, model.JobStagePolling)
	interval := time.Duration(settings.PollIntervalSeconds) * time.Second
	// 轮询次数上限跟着「执行上限 / 轮询间隔」走，只作为上游永远 pending 时的兜底：
	// 正常情况由 ctx 的执行超时先结束，这里留 10% 余量即可，不能写死成固定次数，
	// 否则执行上限调大后会被次数上限提前截断。
	maxAttempts := int(float64(settings.RunTimeoutSeconds)/float64(settings.PollIntervalSeconds)*1.1) + 10
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	attempts := job.PollCount
	for {
		select {
		case <-ctx.Done():
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, errors.New("生成超时")
			}
			return nil, ErrJobCancelled
		case <-ticker.C:
		}
		attempts++
		if attempts > maxAttempts {
			return nil, errors.New("上游任务长时间未完成")
		}
		_ = s.db.Model(&model.GenerationJob{}).Where("id = ?", job.ID).UpdateColumn("poll_count", attempts).Error

		payload, status, err := s.fetchPoll(ctx, job)
		if err != nil {
			// 单次轮询失败不立即判失败：上游偶发 5xx 很常见，下一次继续试。
			continue
		}
		if status < 200 || status >= 300 {
			// 404/410 也只是「这一刻查不到」，可能任务刚创建还没落库，继续等。
			continue
		}
		state := mediapayload.TaskStatusGroup(mediapayload.FindTaskStatus(payload))
		switch state {
		case "failed":
			return nil, errors.New(jobPayloadError(payload))
		case "review":
			// 结果待确认：上游要求停止轮询、保留任务号并联系站点核对，不能自动重发。
			if taskID := strings.TrimSpace(job.UpstreamTaskID); taskID != "" {
				return nil, fmt.Errorf("任务结果待确认（REQUIRES_REVIEW）：任务号 %s，请保留任务号并联系管理员核对，不要重复提交", taskID)
			}
			return nil, errors.New("任务结果待确认（REQUIRES_REVIEW）：上游未返回任务号，请保留任务记录并联系管理员核对，不要重复提交")
		case "pending", "unknown":
			continue
		}
		_ = s.db.Model(&model.GenerationJob{}).Where("id = ?", job.ID).
			UpdateColumn("upstream_status", mediapayload.FindTaskStatus(payload)).Error
		return s.collectResult(ctx, job, payload)
	}
}

// fetchPoll 查询一次上游任务状态；部分图片协议只认 POST 查询，失败时退回原始创建地址。
func (s *GenerationJobService) fetchPoll(ctx context.Context, job *model.GenerationJob) (any, int, error) {
	response, err := s.doRequest(ctx, job, job.UpstreamPollURL, http.MethodGet, nil)
	if err != nil {
		return nil, 0, err
	}
	status := response.Status
	payload, decodeErr := decodePayload(response.Body)
	// Midjourney Proxy 的查询接口只认 GET，404 只是任务还没落库，不能退回 POST 重试。
	if (status == http.StatusBadRequest || status == http.StatusNotFound || status == http.StatusMethodNotAllowed ||
		status == http.StatusUnsupportedMediaType || status == http.StatusUnprocessableEntity) && job.UpstreamPollPath != "" &&
		!mediapayload.IsMidjourneyURL(job.UpstreamPollURL) && !mediapayload.IsMidjourneyNativeURL(job.UpstreamPollURL) {
		retryTarget, retryBody := mediapayload.TaskRetryRequest(job.UpstreamPollURL, job.UpstreamPollPath, job.Model, job.UpstreamTaskID)
		retryResponse, retryErr := s.doRequest(ctx, job, retryTarget, http.MethodPost, retryBody)
		if retryErr == nil {
			status = retryResponse.Status
			payload, decodeErr = decodePayload(retryResponse.Body)
		}
	}
	if decodeErr != nil {
		return nil, status, decodeErr
	}
	return payload, status, nil
}

// byokKey 取这次请求要用的 BYOK 分组密钥；不是 BYOK 任务返回空。
//
// 已经成功用过某个分组（轮询/下载阶段）就直接沿用，否则按候选分组顺序试，
// 第一个能取到通的就记下来。分组密钥在 MOAI 侧是“按需创建”的，这里复用同一份缓存。
func (s *GenerationJobService) byokKey(job *model.GenerationJob) (string, error) {
	if s.wallet == nil || job.BYOKBindingID == "" {
		return "", nil
	}
	var byokGroups []string
	if len(job.BYOKGroups) > 0 {
		_ = json.Unmarshal(job.BYOKGroups, &byokGroups)
	}
	route, err := s.wallet.RouteForJob(job.UserID, job.BYOKBindingID, byokGroups)
	if err != nil {
		return "", err
	}
	// 上游任务已经创建成功：后续轮询必须用同一个分组的密钥。
	if job.BYOKGroup != "" {
		route.Groups = []string{job.BYOKGroup}
		key, keyErr := s.wallet.KeyForGroup(route, job.BYOKGroup)
		if keyErr != nil {
			return "", keyErr
		}
		return key, nil
	}
	if len(route.Groups) == 0 {
		return "", errors.New("没有可用的 MOAI 分组")
	}
	var lastErr error
	for _, group := range route.Groups {
		key, keyErr := s.wallet.KeyForGroup(route, group)
		if keyErr != nil {
			lastErr = keyErr
			continue
		}
		// 记住本次生效的分组，异步任务后续轮询沿用它。
		_ = s.db.Model(&model.GenerationJob{}).Where("id = ?", job.ID).
			UpdateColumn("byok_group", group).Error
		job.BYOKGroup = group
		return key, nil
	}
	if lastErr != nil {
		return "", lastErr
	}
	return "", errors.New("没有可用的 MOAI 分组")
}

// doRequest 通过代理层重放请求：真实密钥注入、普通用户的目标地址限制都在这一层。
func (s *GenerationJobService) doRequest(ctx context.Context, job *model.GenerationJob, target, method string, body []byte) (*jobResponse, error) {
	var reader io.Reader
	if len(body) > 0 {
		reader = bytes.NewReader(body)
	}
	header := http.Header{}
	if len(job.HeadersJSON) > 0 {
		var stored http.Header
		if err := json.Unmarshal(job.HeadersJSON, &stored); err == nil {
			header = stored
		}
	}
	contentType := job.ContentType
	if contentType == "" {
		contentType = header.Get("Content-Type")
	}
	if contentType != "" && len(body) > 0 {
		header.Set("Content-Type", contentType)
	}
	overrideKey, err := s.byokKey(job)
	if err != nil {
		return nil, err
	}
	response, err := s.proxy.Do(ProxyRequest{
		CredentialID: job.CredentialID,
		TargetURL:    target,
		Method:       method,
		Header:       header,
		Body:         reader,
		Context:      ctx,
		UserIsAdmin:  job.UserRole == "admin",
		// BYOK 时用用户自己 MOAI 账号的分组密钥覆盖渠道密钥。
		OverrideKey: overrideKey,
	})
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	type result struct {
		data    []byte
		status  int
		header  http.Header
		readErr error
	}
	ch := make(chan result, 1)
	go func() {
		// 多读 1 字节：只用 LimitReader(max) 读到上限会正常 EOF，
		// 无法区分「刚好读完」和「被截断」，截短的媒体仍能通过校验并被当成功保存。
		data, readErr := io.ReadAll(io.LimitReader(response.Body, maxJobResponseBytes+1))
		ch <- result{data: data, status: response.Status, header: response.Header, readErr: readErr}
	}()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case value := <-ch:
		if value.readErr != nil {
			return nil, value.readErr
		}
		if int64(len(value.data)) > maxJobResponseBytes {
			return nil, fmt.Errorf("上游响应超过 %d MiB 上限，已拒绝保存", maxJobResponseBytes>>20)
		}
		return &jobResponse{Status: value.status, Header: value.header, Body: value.data}, nil
	}
}

type jobResponse struct {
	Status int
	Header http.Header
	Body   []byte
}

// upstreamFailure 把上游非 2xx 响应转成可读错误。
func upstreamFailure(response *jobResponse) error {
	var payload any
	if json.Unmarshal(response.Body, &payload) == nil {
		if message := mediapayload.PayloadError(payload); message != "" {
			return errors.New(message)
		}
	}
	body := strings.TrimSpace(string(response.Body))
	if len(body) > 300 {
		body = body[:300]
	}
	if body == "" {
		return fmt.Errorf("上游返回失败（HTTP %d）", response.Status)
	}
	return fmt.Errorf("上游返回失败（HTTP %d）：%s", response.Status, body)
}

func decodePayload(body []byte) (any, error) {
	var payload any
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, errors.New("上游返回了无法解析的内容")
	}
	return payload, nil
}

func mustJSON(value any) []byte {
	raw, _ := json.Marshal(value)
	return raw
}

func isJSONContent(contentType string) bool {
	lower := strings.ToLower(contentType)
	return strings.Contains(lower, "json")
}

// responseLooksLikeJSON 判断上游 2xx 响应是否应按 JSON 解析。
// 有的中转（如 New API 的 /mj/submit/*）把 JSON 原样写回却不带 application/json 头，
// 只按 Content-Type 判断会把 JSON 结果误当成媒体字节。
func responseLooksLikeJSON(contentType string, body []byte) bool {
	if isJSONContent(contentType) {
		return true
	}
	trimmed := bytes.TrimSpace(body)
	return len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[')
}

// jobPayloadError 取上游给出的具体失败原因，取不到给个通用文案。
func jobPayloadError(payload any) string {
	if message := mediapayload.PayloadError(payload); message != "" {
		return message
	}
	return "生成失败，请稍后重试"
}

// collectResult 从终态响应里取出产物并转存到本站存储。
func (s *GenerationJobService) collectResult(ctx context.Context, job *model.GenerationJob, payload any) (*jobResult, error) {
	// 文件类也由服务端转存：用户关掉页面后结果仍要能找回，
	// 只把上游原始终态额外保留一份，供前端做二次处理。
	s.setStage(job.ID, model.JobStageDownloading)
	receivedAt := time.Now()

	// 文件任务直接按角色转存，必须在通用循环之前分流：
	// 通用循环只按下标取地址，会丢掉 primary_url / zip_url 的角色，
	// 若先跑通用循环再跑按角色转存，同一份主文件和 ZIP 会被下载保存两遍。
	// 重复保存的后果是第二批覆盖 items 后第一批存储键丢失（取消/超时退款时
	// 清不掉那些文件），并且上游地址若只能用一次，第二次转存还会把本来
	// 已经成功取得的主文件判为失败。
	if job.Kind == model.JobKindFile {
		primary, zip, err := s.collectFileArtifacts(ctx, job, payload)
		if err != nil {
			return nil, err
		}
		items := []GenerationJobItem{*primary}
		if zip != nil {
			items = append(items, *zip)
		}
		return &jobResult{Items: items, Raw: payload, ReceivedAt: receivedAt}, nil
	}

	urls := mediapayload.FindResultURLs(payload)
	// OpenAI / MiniMax 的视频完成态只给 content 下载地址，没有 url 字段。
	if len(urls) == 0 && job.Kind == model.JobKindVideo {
		if contentURL := mediapayload.TaskContentURL(job.UpstreamPollURL); contentURL != "" {
			urls = []string{contentURL}
		}
	}
	if len(urls) == 0 {
		return nil, errors.New(jobPayloadError(payload))
	}

	items := make([]GenerationJobItem, 0, len(urls))
	for index, source := range urls {
		if err := ctx.Err(); err != nil {
			// 转存期间被取消/超时：已经存下的部分产物必须清掉，
			// 否则任务退款后用户仍能从素材库拿到这一部分。
			s.discardItems(job, items)
			return nil, err
		}
		item, err := s.storeRemote(ctx, job, job.Kind, source, index)
		if err != nil {
			// 这次转存失败后必须确认是否为取消/超时：是的话任务会被判退款结束，
			// 已经存下的部分产物不能留（否则退款后仍能从素材库取到内容）。
			// 这里不能只 continue：取消发生在下载中途时，循环顶部的 ctx 检查
			// 已经过去了，必须在这里补一次。
			if ctxErr := ctx.Err(); ctxErr != nil {
				s.discardItems(job, items)
				return nil, ctxErr
			}
			// 普通多产物任务的每个结果都是必需产物：任一本地转存失败都不能按成功结算，
			// 否则用户被完整扣费却只拿到部分资源。先清理已保存的部分，再把整体错误交给 runJob 失败退款。
			s.discardItems(job, items)
			return nil, err
		}
		items = append(items, *item)
	}
	if len(items) == 0 {
		return nil, errors.New("生成结果转存失败")
	}
	// Midjourney 原生协议一次出四张单图时，上游还给出四宫格（gridImageUrl）。
	// 额外转存一份并标记 role=grid，供前端在「分图 / 四宫格」之间自由切换，
	// 不需要为了单图展示重新生成。四宫格是展示增强，转存失败时不拖垮已成功的分图。
	if gridURL := mediapayload.FindGridURL(payload); gridURL != "" && len(items) > 1 {
		if err := ctx.Err(); err != nil {
			s.discardItems(job, items)
			return nil, err
		}
		gridItem, gridErr := s.storeRemote(ctx, job, job.Kind, gridURL, len(items))
		if gridErr == nil {
			gridItem.Role = "grid"
			items = append(items, *gridItem)
		} else if ctxErr := ctx.Err(); ctxErr != nil {
			s.discardItems(job, items)
			return nil, ctxErr
		} else {
			log.Printf("Midjourney 四宫格转存失败，仅保留分图 job=%s: %v", job.ID, gridErr)
		}
	}
	return &jobResult{Items: items, Raw: payload, ReceivedAt: receivedAt}, nil
}

// collectFileArtifacts 按上游约定的角色转存文件产物：必须存在主文件，
// ZIP 是可选项。缺少 primary_url 时整单失败，不能拿 ZIP 顶替主文件。
func (s *GenerationJobService) collectFileArtifacts(ctx context.Context, job *model.GenerationJob, payload any) (*GenerationJobItem, *GenerationJobItem, error) {
	var primaryURL, zipURL string
	for _, entry := range mediapayload.FindResultURLsWithRole(payload) {
		if entry.Role == "primary" && primaryURL == "" {
			primaryURL = entry.URL
		}
		if entry.Role == "zip" && zipURL == "" {
			zipURL = entry.URL
		}
	}
	if primaryURL == "" {
		return nil, nil, errors.New("上游没有返回主文件，无法按成功结算")
	}
	primary, err := s.storeRemote(ctx, job, job.Kind, primaryURL, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("主文件转存失败：%w", err)
	}
	if zipURL == "" {
		return primary, nil, nil
	}
	zip, err := s.storeRemote(ctx, job, job.Kind, zipURL, 1)
	if err != nil {
		// ZIP 只是附带打包，失败不阻断主文件交付。
		log.Printf("文件任务 ZIP 转存失败 id=%s: %v", job.ID, err)
		return primary, nil, nil
	}
	return primary, zip, nil
}

// storeInlineBytes 把上游直接返回的媒体字节存为本站资源。
func (s *GenerationJobService) storeInlineBytes(ctx context.Context, job *model.GenerationJob, content []byte, contentType, role string) (*jobResult, error) {
	if int64(len(content)) > MaxRemoteMediaBytes {
		return nil, fmt.Errorf("生成结果超过 %d MB 限制", MaxRemoteMediaBytes>>20)
	}
	if !mediapayload.ValidMediaBytes(content, job.Kind, contentType) {
		snippet := truncateRunes(strings.TrimSpace(string(content)), 200)
		if snippet == "" {
			return nil, fmt.Errorf("上游返回了空响应（HTTP 200，Content-Type: %s），没有拿到有效媒体", contentType)
		}
		if strings.HasPrefix(snippet, "<") {
			return nil, fmt.Errorf("上游返回了 HTML 页面而不是媒体（HTTP 200，Content-Type: %s）：%s", contentType, snippet)
		}
		return nil, fmt.Errorf("上游响应不是有效的媒体文件（HTTP 200，Content-Type: %s）：%s", contentType, snippet)
	}
	receivedAt := time.Now()
	item, err := s.saveBytes(ctx, job, job.Kind, content, resolveJobMimeType(job.Kind, content, contentType), role)
	if err != nil {
		return nil, err
	}
	return &jobResult{Items: []GenerationJobItem{*item}, ReceivedAt: receivedAt}, nil
}

// storeRemote 转存一个上游结果地址：data: 直接解码，公网地址交给转存服务。
func (s *GenerationJobService) storeRemote(ctx context.Context, job *model.GenerationJob, kind, source string, index int) (*GenerationJobItem, error) {
	if content, meta, ok := mediapayload.DecodeDataURL(source); ok {
		mimeType := meta
		if comma := strings.Index(mimeType, ","); comma >= 0 {
			mimeType = mimeType[:comma]
		}
		return s.saveBytes(ctx, job, kind, content, resolveJobMimeType(kind, content, mimeType), jobItemRole(job, index))
	}
	// 下载必须受任务 context 控制：否则用户已经取消/任务已超时，
	// 这条下载仍会跑完、保存产物并按成功结算。
	result, err := s.imports.Import(ctx, ImportInput{
		UserID:   job.UserID,
		JobID:    job.ID,
		URL:      source,
		Title:    jobTitle(job, index),
		Source:   "generated",
		Kind:     kind,
		Metadata: map[string]any{"jobId": job.ID, "model": job.Model},
	})
	if err != nil {
		// 结果地址不在公网（例如上游内网 CDN）时，退回经代理层抓取。
		if content, contentType, fallbackErr := s.fetchViaProxy(ctx, job, kind, source); fallbackErr == nil {
			return s.saveBytes(ctx, job, kind, content, resolveJobMimeType(kind, content, contentType), jobItemRole(job, index))
		}
		return nil, err
	}
	// Import 内部已检查过取消并清理，但它返回后到这里仍有窗口：
	// 取消可能恰好发生在 Import 完成与结算之间，此时产物已落库。
	// 再确认一次，取消胜出就把这条刚存下的产物删掉。
	if err := ctx.Err(); err != nil {
		if cleanupErr := s.storage.Delete(CleanupInput{UserID: job.UserID, StorageKey: result.StorageKey}); cleanupErr != nil {
			log.Printf("清理已保存的生成产物失败 job=%s key=%s: %v", job.ID, result.StorageKey, cleanupErr)
			return nil, fmt.Errorf("任务已取消，但清理已保存产物失败: %w", cleanupErr)
		}
		log.Printf("任务取消胜出，已清理已保存产物 job=%s key=%s", job.ID, result.StorageKey)
		return nil, err
	}
	return &GenerationJobItem{
		StorageKey: result.StorageKey,
		Bytes:      result.Bytes,
		MimeType:   result.MimeType,
		Width:      result.Width,
		Height:     result.Height,
		URL:        result.URL,
		Role:       jobItemRole(job, index),
	}, nil
}

// fetchViaProxy 用渠道密钥抓回结果字节，适用于不属于公网地址的结果链接。
func (s *GenerationJobService) fetchViaProxy(ctx context.Context, job *model.GenerationJob, kind, source string) ([]byte, string, error) {
	header := http.Header{}
	if job.Kind == model.JobKindVideo && isGeminiResultHost(source) {
		if key, err := s.proxy.CredentialKey(job.CredentialID); err == nil && key != "" {
			header.Set("x-goog-api-key", key)
		}
	}
	response, err := s.doRequest(ctx, job, source, http.MethodGet, nil)
	if err != nil {
		return nil, "", err
	}
	if response.Status < 200 || response.Status >= 300 {
		return nil, "", fmt.Errorf("结果下载失败（HTTP %d）", response.Status)
	}
	if !mediapayload.ValidMediaBytes(response.Body, kind, response.Header.Get("Content-Type")) {
		return nil, "", errors.New("结果地址不是有效的媒体文件")
	}
	return response.Body, response.Header.Get("Content-Type"), nil
}

func isGeminiResultHost(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return strings.EqualFold(parsed.Hostname(), "generativelanguage.googleapis.com")
}

func jobItemRole(job *model.GenerationJob, index int) string {
	if job.Kind == model.JobKindFile {
		if index == 0 {
			return "primary"
		}
		return "zip"
	}
	return ""
}

func jobTitle(job *model.GenerationJob, index int) string {
	modelName := strings.TrimSpace(job.Model)
	if modelName == "" {
		modelName = job.Kind
	}
	if index > 0 {
		return fmt.Sprintf("%s %d", modelName, index+1)
	}
	return modelName
}

func resolveJobMimeType(kind string, content []byte, declared string) string {
	switch kind {
	case model.JobKindImage:
		if mimeType := ResolveImageMime(content, declared); strings.HasPrefix(mimeType, "image/") {
			return mimeType
		}
		return "image/png"
	case model.JobKindVideo:
		if strings.HasPrefix(declared, "video/") {
			return declared
		}
		return "video/mp4"
	case model.JobKindAudio:
		if strings.HasPrefix(declared, "audio/") {
			return declared
		}
		return "audio/mpeg"
	}
	if declared != "" {
		return declared
	}
	return "application/octet-stream"
}

// saveBytes 把媒体字节落成当前用户的资源。
//
// ctx 必须传进来：Storage.Save 内部是不接收 ctx 的 DB 事务，取消可能恰好
// 发生在保存过程中。保存前后各确认一次 ctx，取消胜出时把刚写入的
// user_files / user_resources 清掉，避免「已退款但素材库仍有产物」。
func (s *GenerationJobService) saveBytes(ctx context.Context, job *model.GenerationJob, kind string, content []byte, mimeType, role string) (*GenerationJobItem, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	storageKey := kind + ":" + newID()
	title := jobTitle(job, 0)
	metadata := map[string]any{"jobId": job.ID, "model": job.Model, "source": "job"}
	if width, height := imageSize(content); width > 0 {
		metadata["width"] = width
		metadata["height"] = height
	}
	publicURL, err := s.storage.Save(SaveInput{
		UserID:     job.UserID,
		StorageKey: storageKey,
		JobID:      job.ID,
		MimeType:   mimeType,
		Title:      title,
		Source:     "generated",
		Metadata:   metadata,
		Content:    content,
	})
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		if cleanupErr := s.storage.Delete(CleanupInput{UserID: job.UserID, StorageKey: storageKey}); cleanupErr != nil {
			log.Printf("清理已保存的生成产物失败 job=%s key=%s: %v", job.ID, storageKey, cleanupErr)
			return nil, fmt.Errorf("任务已取消，但清理已保存产物失败: %w", cleanupErr)
		}
		log.Printf("任务取消胜出，已清理已保存产物 job=%s key=%s", job.ID, storageKey)
		return nil, err
	}
	item := &GenerationJobItem{
		StorageKey: storageKey,
		Bytes:      int64(len(content)),
		MimeType:   mimeType,
		URL:        publicURL,
		Role:       role,
	}
	if width, height := imageSize(content); width > 0 {
		item.Width, item.Height = width, height
	}
	return item, nil
}

func (s *GenerationJobService) setStage(jobID, stage string) {
	if err := s.db.Model(&model.GenerationJob{}).Where("id = ?", jobID).
		Updates(map[string]any{"stage": stage, "updated_at": time.Now()}).Error; err != nil {
		log.Printf("更新生成任务阶段失败 id=%s: %v", jobID, err)
	}
}

// CancelAll 进程退出前中断所有执行中的任务（避免留下 running 状态）。
func (s *GenerationJobService) CancelAll() {
	s.Stop()
}
