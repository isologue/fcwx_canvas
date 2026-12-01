package model

import "time"

// 能力枚举：语言 / 生图 / 视频 / 音频 / 文件。
const (
	CapabilityText  = "text"
	CapabilityImage = "image"
	CapabilityVideo = "video"
	CapabilityAudio = "audio"
	CapabilityFile  = "file"
)

// Channel 是同一上游地址下的渠道，具体密钥与协议放在 ChannelCredential。
// 一个渠道对应一个 Base URL，下面可以挂多把密钥（每把密钥可以拉不同的模型）。
type Channel struct {
	ID        string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	Name      string    `gorm:"column:name;type:text;not null" json:"name"`
	BaseURL   string    `gorm:"column:base_url;type:text;not null;default:''" json:"baseUrl"`
	Enabled   bool      `gorm:"column:enabled;type:boolean;not null;default:true" json:"enabled"`
	SortOrder int       `gorm:"column:sort_order;type:int;not null;default:0" json:"sortOrder"`
	CreatedAt time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (Channel) TableName() string { return "channels" }

// ChannelCredential 是渠道下的一把密钥（接入点）：同一渠道共享 Base URL，
// 每把密钥可以单独配置协议，并拉取/维护自己的模型列表。
// API Key 以 AES-GCM 加密存储，永不下发前端。
type ChannelCredential struct {
	ID                          string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	ChannelID                   string    `gorm:"column:channel_id;type:text;not null;index" json:"channelId"`
	Name                        string    `gorm:"column:name;type:text;not null" json:"name"`
	APIKeyCipher                string    `gorm:"column:api_key_cipher;type:text;not null;default:''" json:"-"`
	APIFormat                   string    `gorm:"column:api_format;type:text;not null;default:'openai'" json:"apiFormat"`
	APIFormatMode               string    `gorm:"column:api_format_mode;type:text;not null;default:'auto'" json:"apiFormatMode"`
	ImageResponseFormat         string    `gorm:"column:image_response_format;type:text;not null;default:'url'" json:"imageResponseFormat"`
	ReferenceImageRequestFormat string    `gorm:"column:reference_image_request_format;type:text;not null;default:'url'" json:"referenceImageRequestFormat"`
	Enabled                     bool      `gorm:"column:enabled;type:boolean;not null;default:true" json:"enabled"`
	SortOrder                   int       `gorm:"column:sort_order;type:int;not null;default:0" json:"sortOrder"`
	CreatedAt                   time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt                   time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (ChannelCredential) TableName() string { return "channel_credentials" }

// ChannelModel 是某把密钥下的具体模型，capabilities 决定用户界面把它归到哪类能力。
type ChannelModel struct {
	ID           string `gorm:"column:id;primaryKey;type:text" json:"id"`
	CredentialID string `gorm:"column:credential_id;type:text;index" json:"credentialId"`
	ModelName    string `gorm:"column:model_name;type:text;not null" json:"modelName"`
	DisplayName  string `gorm:"column:display_name;type:text;not null;default:''" json:"displayName"`
	// Capabilities 是这个模型支持的能力，一个模型可以同时用于多种生成。
	Capabilities []string `gorm:"column:capabilities;type:jsonb;not null;default:'[]';serializer:json" json:"capabilities"`
	// CreditCost 是该模型每次调用的点数消耗，0 表示免费。
	CreditCost int64 `gorm:"column:credit_cost;type:bigint;not null;default:0" json:"creditCost"`
	// RelayGroup 是 BYOK 时指定的 MOAI 中转分组名称；空表示自动按价格选组。
	RelayGroup string    `gorm:"column:relay_group;type:text;not null;default:'" json:"relayGroup"`
	Enabled    bool      `gorm:"column:enabled;type:boolean;not null;default:true" json:"enabled"`
	SortOrder  int       `gorm:"column:sort_order;type:int;not null;default:0" json:"sortOrder"`
	CreatedAt  time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt  time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (ChannelModel) TableName() string { return "channel_models" }

// 点数流水类型。必须与 credit_transactions_type_check 约束保持一致，
// 新增类型时同步更新 database.Migrate 里的约束重建逻辑。
const (
	CreditTypeConsume     = "consume"
	CreditTypeRefund      = "refund"
	CreditTypeAdminAdjust = "admin_adjust"
	// CreditTypeRedeem 是用户用兑换码充值的点数，金额为正。
	CreditTypeRedeem = "redeem"
)

// CreditTransaction 记录每一次点数变动，balance_after 便于用户自查。
type CreditTransaction struct {
	ID             string  `gorm:"column:id;primaryKey;type:text" json:"id"`
	UserID         string  `gorm:"column:user_id;type:text;not null;index" json:"userId"`
	Amount         int64   `gorm:"column:amount;type:bigint;not null" json:"amount"`
	Type           string  `gorm:"column:type;type:text;not null" json:"type"`
	Reason         string  `gorm:"column:reason;type:text;not null;default:''" json:"reason"`
	BalanceAfter   int64   `gorm:"column:balance_after;type:bigint;not null;default:0" json:"balanceAfter"`
	OperatorUserID *string `gorm:"column:operator_user_id;type:text" json:"operatorUserId"`
	ModelID        *string `gorm:"column:model_id;type:text" json:"modelId"`
	// RequestID 关联一次生成创建请求，任务失败结算时据此幂等退款。
	RequestID *string `gorm:"column:request_id;type:text;index:idx_credit_transactions_request_id" json:"requestId,omitempty"`
	Refunded  bool    `gorm:"column:refunded;type:boolean;not null;default:false" json:"refunded"`
	// SettledSuccess 一旦为 true，同一请求不能再走失败退款；避免成功后主动报 failed 套现。
	SettledSuccess   bool      `gorm:"column:settled_success;type:boolean;not null;default:false" json:"settledSuccess"`
	UpstreamTaskID   *string   `gorm:"column:upstream_task_id;type:text" json:"upstreamTaskId,omitempty"`
	UpstreamPollURL  *string   `gorm:"column:upstream_poll_url;type:text" json:"upstreamPollUrl,omitempty"`
	UpstreamPollPath *string   `gorm:"column:upstream_poll_path;type:text" json:"upstreamPollPath,omitempty"`
	UpstreamModel    *string   `gorm:"column:upstream_model;type:text" json:"upstreamModel,omitempty"`
	CreatedAt        time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
}

func (CreditTransaction) TableName() string { return "credit_transactions" }
