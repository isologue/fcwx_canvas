package model

import (
	"encoding/json"
	"time"
)

// User 对应既有 app_users 表，密码哈希沿用 HMAC-SHA256(password, JWT_SECRET)。
// username 的唯一性在旧库里是 UNIQUE CONSTRAINT，这里用 unique 声明保持一致，
// 否则 GORM 迁移时会尝试删除名为 uni_app_users_username 的索引并报错。
type User struct {
	ID            string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	Username      string    `gorm:"column:username;type:text;not null;unique" json:"username"`
	DisplayName   string    `gorm:"column:display_name;type:text;not null" json:"displayName"`
	AvatarURL     string    `gorm:"column:avatar_url;type:text;not null;default:''" json:"avatarUrl"`
	PasswordHash  string    `gorm:"column:password_hash;type:text;not null" json:"-"`
	Role          string    `gorm:"column:role;type:text;not null;default:'user'" json:"role"`
	CreditBalance int64     `gorm:"column:credit_balance;type:bigint;not null;default:0" json:"creditBalance"`
	CreatedAt     time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt     time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (User) TableName() string { return "app_users" }

// CanvasProject 对应既有 user_canvas_projects 表，画布内容整体存在 data_json。
type CanvasProject struct {
	UserID          string          `gorm:"column:user_id;primaryKey;type:text" json:"userId"`
	ProjectID       string          `gorm:"column:project_id;primaryKey;type:text" json:"projectId"`
	Title           string          `gorm:"column:title;type:text;not null" json:"title"`
	NodeCount       int             `gorm:"column:node_count;type:int;not null;default:0" json:"nodeCount"`
	ConnectionCount int             `gorm:"column:connection_count;type:int;not null;default:0" json:"connectionCount"`
	DataJSON        json.RawMessage `gorm:"column:data_json;type:jsonb;not null;default:'{}'" json:"dataJson"`
	CreatedAt       time.Time       `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt       time.Time       `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (CanvasProject) TableName() string { return "user_canvas_projects" }

// SharedConfig 对应既有 shared_configs 表，管理员维度的全局配置。
type SharedConfig struct {
	ConfigKey  string          `gorm:"column:config_key;primaryKey;type:text" json:"configKey"`
	ConfigJSON json.RawMessage `gorm:"column:config_json;type:jsonb;not null" json:"configJson"`
	WebDAVJSON json.RawMessage `gorm:"column:webdav_json;type:jsonb;not null;default:'{}'" json:"webdavJson"`
	UpdatedAt  time.Time       `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (SharedConfig) TableName() string { return "shared_configs" }

// UserConfig 对应既有 user_configs 表，单用户的私有配置。
type UserConfig struct {
	UserID     string          `gorm:"column:user_id;primaryKey;type:text" json:"userId"`
	ConfigJSON json.RawMessage `gorm:"column:config_json;type:jsonb;not null" json:"configJson"`
	WebDAVJSON json.RawMessage `gorm:"column:webdav_json;type:jsonb;not null;default:'{}'" json:"webdavJson"`
	UpdatedAt  time.Time       `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (UserConfig) TableName() string { return "user_configs" }

// AICallLog 对应既有 ai_call_logs 表。
type AICallLog struct {
	ID                             string          `gorm:"column:id;primaryKey;type:text" json:"id"`
	UserID                         string          `gorm:"column:user_id;type:text;not null;index" json:"userId"`
	Kind                           string          `gorm:"column:kind;type:text;not null" json:"kind"`
	Model                          string          `gorm:"column:model;type:text;not null;default:''" json:"model"`
	// APIPath 是这次调用实际打到的上游接口路径（如 /v1/images/generations、/mj/submit/imagine）。
	APIPath                        string          `gorm:"column:api_path;type:text;not null;default:''" json:"apiPath"`
	Status                         string          `gorm:"column:status;type:text;not null" json:"status"`
	Reason                         string          `gorm:"column:reason;type:text;not null;default:''" json:"reason"`
	RequestParams                  json.RawMessage `gorm:"column:request_params;type:jsonb" json:"requestParams"`
	ResponseResult                 json.RawMessage `gorm:"column:response_result;type:jsonb" json:"responseResult"`
	ErrorMessage                   *string         `gorm:"column:error_message;type:text" json:"errorMessage"`
	DurationSeconds                *float64        `gorm:"column:duration_seconds;type:double precision" json:"durationSeconds"`
	UpstreamDurationSeconds        *float64        `gorm:"column:upstream_duration_seconds;type:double precision" json:"upstreamDurationSeconds"`
	LocalProcessingDurationSeconds *float64        `gorm:"column:local_processing_duration_seconds;type:double precision" json:"localProcessingDurationSeconds"`
	CreatedAt                      time.Time       `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt                      time.Time       `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (AICallLog) TableName() string { return "ai_call_logs" }

// NewModels 返回需要由 Go 后端新建或补列的表。
// 已有的旧表（app_users、user_canvas_projects、shared_configs 等）结构已稳定且含真实数据，
// 刻意不纳入 AutoMigrate：GORM 会尝试"修正"旧表的约束和索引，
// 与历史建表语句不一致时会直接报错导致启动失败。
func NewModels() []any {
	return []any{
		&Channel{},
		&ChannelCredential{},
		&ChannelModel{},
		&UserModelGroup{},
		&UserModel{},
		&UserModelCandidate{},
		// 点数流水表在旧库里已存在但为空，这里补 model_id/request_id/refunded，用于扣点追溯和幂等退款。
		&CreditTransaction{},
		&RedeemCode{},
		&ShowcaseItem{},
		&RelayBinding{},
		&RelayKey{},
		// 后端生成任务：非流式生成由服务端持有执行，浏览器只提交和查询。
		&GenerationJob{},
	}
}
