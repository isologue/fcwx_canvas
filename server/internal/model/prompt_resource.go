package model

import (
	"encoding/json"
	"time"
)

// PromptResource 是提示词库的存储单元。
//
// 一条提示词和它的配图共用一张表，靠 kind 区分：
// kind = "prompt" 存文案与元数据，kind = "image" 存图片二进制。
// 两者用 (source_id, identity_key) 关联成一条完整的提示词。
type PromptResource struct {
	ID          string          `gorm:"column:id;primaryKey;type:text" json:"id"`
	SourceID    string          `gorm:"column:source_id;type:text;not null" json:"sourceId"`
	SourceName  string          `gorm:"column:source_name;type:text;not null;default:''" json:"sourceName"`
	PromptID    string          `gorm:"column:prompt_id;type:text;not null" json:"promptId"`
	IdentityKey string          `gorm:"column:identity_key;type:text;not null" json:"identityKey"`
	Kind        string          `gorm:"column:kind;type:text;not null" json:"kind"`
	ImageRole   string          `gorm:"column:image_role;type:text;not null;default:''" json:"imageRole"`
	ImageIndex  int             `gorm:"column:image_index;type:int;not null;default:0" json:"imageIndex"`
	Status      string          `gorm:"column:status;type:text;not null;default:'active'" json:"status"`
	Title       string          `gorm:"column:title;type:text;not null;default:''" json:"title"`
	SourceURL   string          `gorm:"column:source_url;type:text;not null;default:''" json:"sourceUrl"`
	DataJSON    json.RawMessage `gorm:"column:data_json;type:jsonb" json:"data"`
	MimeType    string          `gorm:"column:mime_type;type:text;not null;default:''" json:"mimeType"`
	Bytes       int64           `gorm:"column:bytes;type:bigint;not null;default:0" json:"bytes"`
	Content     []byte          `gorm:"column:content" json:"-"`
	ContentHash string          `gorm:"column:content_hash;type:text;not null;default:''" json:"contentHash"`
	LastSeenAt  *time.Time      `gorm:"column:last_seen_at" json:"lastSeenAt"`
	DeletedAt   *time.Time      `gorm:"column:deleted_at" json:"deletedAt"`
	CreatedAt   time.Time       `gorm:"column:created_at;not null;default:now()" json:"createdAt"`
	UpdatedAt   time.Time       `gorm:"column:updated_at;not null;default:now()" json:"updatedAt"`
}

func (PromptResource) TableName() string { return "prompt_resources" }

// 提示词可用状态：用户只看到 active 与 upstream_missing，admin_deleted 仅管理员可见。
const (
	PromptStatusActive   = "active"
	PromptStatusMissing  = "upstream_missing"
	PromptStatusAdminDel = "admin_deleted"
	PromptKindPrompt     = "prompt"
	PromptKindImage      = "image"
	PromptImageRoleCover = "cover"
	PromptImageRoleThumb = "thumb"
	PromptImageRoleRef   = "reference"
)

// PromptSource 是提示词来源，存在 shared_configs 的 prompt_sources 配置里。
type PromptSource struct {
	ID       string `json:"id"`
	URL      string `json:"url"`
	Name     string `json:"name"`
	BuiltIn  bool   `json:"builtIn"`
	Enabled  bool   `json:"enabled"`
	Homepage string `json:"homepage"`
}

// PromptSyncFailure 是同步中失败的单条提示词记录。
type PromptSyncFailure struct {
	PromptID    string `json:"promptId"`
	IdentityKey string `json:"identityKey"`
	Title       string `json:"title"`
	Kind        string `json:"kind"`
	Error       string `json:"error"`
	UpdatedAt   string `json:"updatedAt"`
}

// PromptSourceStatus 记录单个来源最近一次同步的结果。
type PromptSourceStatus struct {
	SourceID      string              `json:"sourceId"`
	Count         int                 `json:"count"`
	TotalCount    int                 `json:"totalCount"`
	FailedCount   int                 `json:"failedCount"`
	LastSuccessAt string              `json:"lastSuccessAt"`
	LastSyncAt    string              `json:"lastSyncAt"`
	LastError     string              `json:"lastError"`
	Failures      []PromptSyncFailure `json:"failures,omitempty"`
}

// PromptSourceSchedule 是自动同步的间隔与上次拉取时间。
type PromptSourceSchedule struct {
	IntervalMinutes int    `json:"intervalMinutes"`
	LastFetchedAt   string `json:"lastFetchedAt"`
}

// PromptSourceSettings 对应 shared_configs.config_json 的完整结构。
type PromptSourceSettings struct {
	Sources        []PromptSource                `json:"sources"`
	Schedule       PromptSourceSchedule          `json:"schedule"`
	Statuses       map[string]PromptSourceStatus `json:"statuses"`
	PublicHomepage bool                          `json:"publicHomepage"`
}
