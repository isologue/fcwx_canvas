package model

import "time"

// UserModelGroup 是用户端看到的模型分组，例如「低质量模型」「高质量模型」。
type UserModelGroup struct {
	ID        string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	Name      string    `gorm:"column:name;type:text;not null" json:"name"`
	SortOrder int       `gorm:"column:sort_order;type:int;not null;default:0" json:"sortOrder"`
	Enabled   bool      `gorm:"column:enabled;type:boolean;not null;default:true" json:"enabled"`
	CreatedAt time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (UserModelGroup) TableName() string { return "user_model_groups" }

// UserModel 是用户选择的一个模型，背后对应多个渠道模型（按 Candidates 顺序依次尝试）。
type UserModel struct {
	ID           string   `gorm:"column:id;primaryKey;type:text" json:"id"`
	GroupID      string   `gorm:"column:group_id;type:text;not null;index" json:"groupId"`
	Name         string   `gorm:"column:name;type:text;not null" json:"name"`
	Capabilities []string `gorm:"column:capabilities;type:jsonb;not null;default:'[]';serializer:json" json:"capabilities"`
	CreditCost   int64    `gorm:"column:credit_cost;type:bigint;not null;default:0" json:"creditCost"`
	// BillingMode 取 per_call（按次）或 per_second（按秒）；按秒时点数乘以实际秒数。
	BillingMode string `gorm:"column:billing_mode;type:text;not null;default:'per_call'" json:"billingMode"`
	// PriceTiers 是按清晰度覆盖的单价，key 为 480p/720p/768p/1080p/2K/4K，值为内部点数单位。
	PriceTiers map[string]int64 `gorm:"column:price_tiers;type:jsonb;not null;default:'{}';serializer:json" json:"priceTiers"`
	// DefaultQuality 是请求里识别不到清晰度时使用的档位；空表示回落到 CreditCost。
	DefaultQuality string `gorm:"column:default_quality;type:text;not null;default:''" json:"defaultQuality"`
	// MJFastMultiplierBps 是 Midjourney 原生 Fast 模式相对 Relax 价格的倍率（万分比，20000 = 2.00 倍）。
	MJFastMultiplierBps int64     `gorm:"column:mj_fast_multiplier_bps;type:bigint;not null;default:20000" json:"mjFastMultiplierBps"`
	SortOrder           int       `gorm:"column:sort_order;type:int;not null;default:0" json:"sortOrder"`
	Enabled             bool      `gorm:"column:enabled;type:boolean;not null;default:true" json:"enabled"`
	CreatedAt           time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt           time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (UserModel) TableName() string { return "user_models" }

// UserModelCandidate 是用户模型背后的一个渠道模型；sort_order 越小越先尝试。
type UserModelCandidate struct {
	ID             string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	UserModelID    string    `gorm:"column:user_model_id;type:text;not null;index" json:"userModelId"`
	ChannelModelID string    `gorm:"column:channel_model_id;type:text;not null;index" json:"channelModelId"`
	SortOrder      int       `gorm:"column:sort_order;type:int;not null;default:0" json:"sortOrder"`
	CreatedAt      time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
}

func (UserModelCandidate) TableName() string { return "user_model_candidates" }
