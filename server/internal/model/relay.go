package model

import (
	"encoding/json"
	"time"
)

// RelayBinding 是用户绑定的 MOAI（New API）账号。
// 访问令牌权限很大（可管理 API Key），只允许加密存储，禁止下发前端。
type RelayBinding struct {
	ID                string          `gorm:"column:id;primaryKey;type:text" json:"id"`
	UserID            string          `gorm:"column:user_id;type:text;not null;uniqueIndex" json:"userId"`
	BaseURL           string          `gorm:"column:base_url;type:text;not null;default:''" json:"baseUrl"`
	AccessTokenCipher string          `gorm:"column:access_token_cipher;type:text;not null;default:''" json:"-"`
	RelayUserID       int64           `gorm:"column:relay_user_id;type:bigint;not null;default:0" json:"relayUserId"`
	RelayUsername     string          `gorm:"column:relay_username;type:text;not null;default:''" json:"relayUsername"`
	RelayDisplayName  string          `gorm:"column:relay_display_name;type:text;not null;default:''" json:"relayDisplayName"`
	RelayGroup        string          `gorm:"column:relay_group;type:text;not null;default:''" json:"relayGroup"`
	GroupsJSON        json.RawMessage `gorm:"column:groups_json;type:jsonb;not null;default:'[]'" json:"-"`
	Quota             int64           `gorm:"column:quota;type:bigint;not null;default:0" json:"quota"`
	UsedQuota         int64           `gorm:"column:used_quota;type:bigint;not null;default:0" json:"usedQuota"`
	QuotaPerUnit      int64           `gorm:"column:quota_per_unit;type:bigint;not null;default:500000" json:"quotaPerUnit"`
	QuotaDisplayType  string          `gorm:"column:quota_display_type;type:text;not null;default:'USD'" json:"quotaDisplayType"`
	LastGroup         string          `gorm:"column:last_group;type:text;not null;default:''" json:"lastGroup"`
	Status            string          `gorm:"column:status;type:text;not null;default:'active'" json:"status"`
	SyncedAt          time.Time       `gorm:"column:synced_at" json:"syncedAt"`
	CreatedAt         time.Time       `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt         time.Time       `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (RelayBinding) TableName() string { return "user_relay_bindings" }

// RelayKey 是系统用用户访问令牌在 MOAI 里创建的 API Key。
// 一个分组一把，按需创建；完整密钥同样只加密存储。
type RelayKey struct {
	ID           string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	BindingID    string    `gorm:"column:binding_id;type:text;not null;index;uniqueIndex:uidx_relay_key_group" json:"bindingId"`
	GroupName    string    `gorm:"column:group_name;type:text;not null;default:'';uniqueIndex:uidx_relay_key_group" json:"groupName"`
	RelayTokenID int64     `gorm:"column:relay_token_id;type:bigint;not null;default:0" json:"relayTokenId"`
	APIKeyCipher string    `gorm:"column:api_key_cipher;type:text;not null;default:''" json:"-"`
	Status       string    `gorm:"column:status;type:text;not null;default:'active'" json:"status"`
	CreatedAt    time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt    time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (RelayKey) TableName() string { return "user_relay_keys" }
