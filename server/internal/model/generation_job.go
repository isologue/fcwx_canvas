package model

import (
	"encoding/json"
	"time"
)

// 生成任务状态。
const (
	JobStatusQueued    = "queued"
	JobStatusRunning   = "running"
	JobStatusSucceeded = "succeeded"
	JobStatusFailed    = "failed"
	JobStatusCancelled = "cancelled"
)

// 生成任务阶段，供前端展示进度。
const (
	JobStageQueued      = "queued"
	JobStageRequesting  = "requesting"
	JobStagePolling     = "polling"
	JobStageDownloading = "downloading"
	JobStageDone        = "done"
)

// 生成任务类型。
const (
	JobKindImage = "image"
	JobKindVideo = "video"
	JobKindAudio = "audio"
	JobKindFile  = "file"
)

// GenerationJob 是一条由服务端持有的生成任务。
//
// 浏览器只提交「要发往上游的请求」和计费线索，之后由服务端建任务、等结果、
// 轮询上游异步任务、把媒体转存到本站存储、写调用日志、结算点数。
// 因此浏览器切页、刷新、关闭都不影响任务本身。
type GenerationJob struct {
	ID     string `gorm:"column:id;primaryKey;type:text" json:"id"`
	UserID string `gorm:"column:user_id;type:text;not null;index:idx_generation_jobs_user" json:"userId"`
	// UserRole 建任务时用户的角色，执行阶段据此决定是否允许访问任意上游地址。
	UserRole string `gorm:"column:user_role;type:text;not null;default:'user'" json:"-"`
	Kind     string `gorm:"column:kind;type:text;not null" json:"kind"`
	Model    string `gorm:"column:model;type:text;not null;default:''" json:"model"`
	// Status 是任务整体状态；Stage 是执行阶段。
	Status string `gorm:"column:status;type:text;not null;index:idx_generation_jobs_status" json:"status"`
	Stage  string `gorm:"column:stage;type:text;not null;default:''" json:"stage"`

	// 要发往上游的请求：由前端按现有协议拼好后原样存下来，执行阶段逐字节重放。
	TargetURL   string          `gorm:"column:target_url;type:text;not null" json:"-"`
	Method      string          `gorm:"column:method;type:text;not null;default:'POST'" json:"-"`
	HeadersJSON json.RawMessage `gorm:"column:headers_json;type:jsonb" json:"-"`
	BodyBytes   []byte          `gorm:"column:body_bytes;type:bytea" json:"-"`
	ContentType string          `gorm:"column:content_type;type:text;not null;default:''" json:"-"`

	// 计费线索：建任务时已扣点，执行阶段用于成功结算 / 失败退款。
	CredentialID    string          `gorm:"column:credential_id;type:text;not null;default:''" json:"-"`
	UserModelID     string          `gorm:"column:user_model_id;type:text;not null;default:''" json:"-"`
	ChargeRequestID string          `gorm:"column:charge_request_id;type:text;not null;default:''" json:"-"`
	ChargeSkipped   bool            `gorm:"column:charge_skipped;type:boolean;not null;default:false" json:"-"`
	RequestParams   json.RawMessage `gorm:"column:request_params_json;type:jsonb" json:"-"`

	// BYOK：用户绑定了自己的 MOAI 账号时用他自己的 Key，不扣平台点数。
	// 只记绑定 ID、候选分组和最终生效的分组，令牌不落这张表（执行阶段按需重新取）。
	BYOKBindingID string          `gorm:"column:byok_binding_id;type:text;not null;default:''" json:"-"`
	BYOKGroups    json.RawMessage `gorm:"column:byok_groups;type:jsonb" json:"-"`
	// BYOKGroup 是实际调用成功的分组，轮询阶段沿用它，避免换组后查不到任务。
	BYOKGroup string `gorm:"column:byok_group;type:text;not null;default:''" json:"-"`
	// MidjourneyMode 是原生 MJ 这次任务的速度（relax / fast）；动作任务继承源任务；非原生协议为空。
	MidjourneyMode string `gorm:"column:midjourney_mode;type:text;not null;default:''" json:"-"`
	// SubmitID 是前端一次明确提交的幂等键；旧任务或未带幂等键的调用为空。
	SubmitID string `gorm:"column:submit_id;type:text;not null;default:'';index" json:"-"`

	// 上游异步任务信息：有 task 时执行阶段只轮询，不再重发创建请求。
	UpstreamTaskID   string `gorm:"column:upstream_task_id;type:text;not null;default:''" json:"-"`
	UpstreamPollURL  string `gorm:"column:upstream_poll_url;type:text;not null;default:''" json:"-"`
	UpstreamPollPath string `gorm:"column:upstream_poll_path;type:text;not null;default:''" json:"-"`
	UpstreamStatus   string `gorm:"column:upstream_status;type:text;not null;default:''" json:"-"`
	// 异步任务在服务重启后从轮询继续：PollCount 记录已经轮询过多少次。
	PollCount int `gorm:"column:poll_count;type:int;not null;default:0" json:"-"`

	// 结果：媒体已经转存到本站存储，前端拿 storageKey 直接展示。
	ResultKind        string          `gorm:"column:result_kind;type:text;not null;default:''" json:"resultKind"`
	ResultJSON        json.RawMessage `gorm:"column:result_json;type:jsonb" json:"result"`
	ResultStorageKeys json.RawMessage `gorm:"column:result_storage_keys;type:jsonb" json:"storageKeys"`
	// CleanupPending 表示任务已退款、但产物还没删干净，等下次启动恢复重试。
	// 它与退款在同一个事务里写入：产物删除在事务之外，删失败时任务已是终态，
	// 主恢复流程不会再扫到它，只能靠这个标记兜底。
	CleanupPending bool `gorm:"column:cleanup_pending;type:bool;not null;default:false" json:"cleanupPending"`
	// CancelRequested 持久化用户主动停止意图：取消结算暂时失败时任务保持 running，
	// 执行协程与重启恢复都据此继续尝试 cancelled 结算（不退款），绝不能降级为 failed 退款。
	CancelRequested bool `gorm:"column:cancel_requested;type:bool;not null;default:false" json:"cancelRequested"`

	ErrorMessage string `gorm:"column:error_message;type:text;not null;default:''" json:"errorMessage"`

	CreatedAt  time.Time  `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	StartedAt  *time.Time `gorm:"column:started_at" json:"startedAt"`
	FinishedAt *time.Time `gorm:"column:finished_at" json:"finishedAt"`
	UpdatedAt  time.Time  `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (GenerationJob) TableName() string { return "generation_jobs" }

// GenerationJobIdempotency 是生成任务的幂等账本：同一个用户的一次提交标识只对应一个任务。
// 它独立于 generation_jobs 保存，任务被清理后仍能识别旧 submitId，避免旧请求被当成新提交。
type GenerationJobIdempotency struct {
	UserID      string    `gorm:"column:user_id;primaryKey;type:text"`
	SubmitID    string    `gorm:"column:submit_id;primaryKey;type:text"`
	Fingerprint string    `gorm:"column:fingerprint;type:text;not null"`
	JobID       string    `gorm:"column:job_id;type:text;not null;index"`
	CreatedAt   time.Time `gorm:"column:created_at;not null"`
	ExpiresAt   time.Time `gorm:"column:expires_at;not null;index"`
}

func (GenerationJobIdempotency) TableName() string { return "generation_job_idempotency" }

// GenerationJobIdempotencyWatermark 记录已被清理的幂等记录中最大的签发时间。
// 管理员调大任务保留期时，已经清理的旧 submitId 也不能被当成新提交；水位只保留一个时间戳，不含请求内容。
type GenerationJobIdempotencyWatermark struct {
	ID                 int       `gorm:"column:id;primaryKey"`
	MaxCleanedIssuedAt time.Time `gorm:"column:max_cleaned_issued_at;not null"`
}

func (GenerationJobIdempotencyWatermark) TableName() string {
	return "generation_job_idempotency_watermark"
}
