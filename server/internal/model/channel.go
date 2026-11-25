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

// Channel 是管理员配置的上游渠道，API Key 以 AES-GCM 加密存储，永不下发前端。
type Channel struct {
	ID           string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	Name         string    `gorm:"column:name;type:text;not null" json:"name"`
	BaseURL      string    `gorm:"column:base_url;type:text;not null;default:''" json:"baseUrl"`
	APIKeyCipher string    `gorm:"column:api_key_cipher;type:text;not null;default:''" json:"-"`
	APIFormat    string    `gorm:"column:api_format;type:text;not null;default:'openai'" json:"apiFormat"`
	APIFormatMode string   `gorm:"column:api_format_mode;type:text;not null;default:'auto'" json:"apiFormatMode"`
	ImageResponseFormat string `gorm:"column:image_response_format;type:text;not null;default:'url'" json:"imageResponseFormat"`
	ReferenceImageRequestFormat string `gorm:"column:reference_image_request_format;type:text;not null;default:'json'" json:"referenceImageRequestFormat"`
	Enabled      bool      `gorm:"column:enabled;type:boolean;not null;default:true" json:"enabled"`
	SortOrder    int       `gorm:"column:sort_order;type:int;not null;default:0" json:"sortOrder"`
	CreatedAt    time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt    time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (Channel) TableName() string { return "channels" }

// ChannelModel 是渠道下的具体模型，capacity 决定用户界面把它归到哪类能力。
type ChannelModel struct {
	ID          string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	ChannelID   string    `gorm:"column:channel_id;type:text;not null;index" json:"channelId"`
	ModelName   string    `gorm:"column:model_name;type:text;not null" json:"modelName"`
	DisplayName string    `gorm:"column:display_name;type:text;not null;default:''" json:"displayName"`
	Capability  string    `gorm:"column:capability;type:text;not null;default:'text'" json:"capability"`
	// CreditCost 是该模型每次调用的点数消耗，0 表示免费。
	CreditCost  int64     `gorm:"column:credit_cost;type:bigint;not null;default:0" json:"creditCost"`
	Script      string    `gorm:"column:script;type:text;not null;default:''" json:"-"`
	Enabled     bool      `gorm:"column:enabled;type:boolean;not null;default:true" json:"enabled"`
	SortOrder   int       `gorm:"column:sort_order;type:int;not null;default:0" json:"sortOrder"`
	CreatedAt   time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt   time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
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
	ID             string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	UserID         string    `gorm:"column:user_id;type:text;not null;index" json:"userId"`
	Amount         int64     `gorm:"column:amount;type:bigint;not null" json:"amount"`
	Type           string    `gorm:"column:type;type:text;not null" json:"type"`
	Reason         string    `gorm:"column:reason;type:text;not null;default:''" json:"reason"`
	BalanceAfter   int64     `gorm:"column:balance_after;type:bigint;not null;default:0" json:"balanceAfter"`
	OperatorUserID *string   `gorm:"column:operator_user_id;type:text" json:"operatorUserId"`
	ModelID        *string   `gorm:"column:model_id;type:text" json:"modelId"`
	CreatedAt      time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
}

func (CreditTransaction) TableName() string { return "credit_transactions" }