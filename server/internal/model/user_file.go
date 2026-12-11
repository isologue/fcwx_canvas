package model

import (
	"encoding/json"
	"time"
)

// UserFile 是用户文件的实际内容，二进制存 PostgreSQL bytea。
//
// 之所以不落磁盘，是为了让单机部署也能随数据库一起备份迁移；
// 文件量大时可以再叠加 WebDAV 作为外部镜像，见 StorageService。
type UserFile struct {
	UserID     string `gorm:"column:user_id;type:text;primaryKey" json:"userId"`
	StorageKey string `gorm:"column:storage_key;type:text;primaryKey" json:"storageKey"`
	// JobID 记录这条文件由哪个生成任务写入，与文件内容在同一次保存里落库。
	// 进程在「产物已保存、产物键尚未落库」之间崩溃时，重启可据此反查产物。
	JobID     string    `gorm:"column:job_id;type:text;not null;default:''" json:"jobId"`
	MimeType  string    `gorm:"column:mime_type;type:text;not null" json:"mimeType"`
	Bytes     int64     `gorm:"column:bytes;type:bigint;not null;default:0" json:"bytes"`
	Content   []byte    `gorm:"column:content;not null" json:"-"`
	UpdatedAt time.Time `gorm:"column:updated_at;not null;default:now()" json:"updatedAt"`
}

func (UserFile) TableName() string { return "user_files" }

// UserResource 是素材索引，指向 user_files 里的内容或一段纯文本。
type UserResource struct {
	UserID       string          `gorm:"column:user_id;type:text;primaryKey" json:"userId"`
	ResourceID   string          `gorm:"column:resource_id;type:text;primaryKey" json:"resourceId"`
	Kind         string          `gorm:"column:kind;type:text;not null" json:"kind"`
	StorageKey   *string         `gorm:"column:storage_key;type:text" json:"storageKey"`
	Title        string          `gorm:"column:title;type:text;not null;default:''" json:"title"`
	TextContent  string          `gorm:"column:text_content;type:text;not null;default:''" json:"textContent"`
	MimeType     string          `gorm:"column:mime_type;type:text;not null;default:''" json:"mimeType"`
	Bytes        int64           `gorm:"column:bytes;type:bigint;not null;default:0" json:"bytes"`
	Source       string          `gorm:"column:source;type:text;not null;default:''" json:"source"`
	MetadataJSON json.RawMessage `gorm:"column:metadata_json;type:jsonb;not null;default:'{}'" json:"metadata"`
	IsSaved      bool            `gorm:"column:is_saved;type:bool;not null;default:false" json:"isSaved"`
	DeletedAt    *time.Time      `gorm:"column:deleted_at" json:"deletedAt"`
	CreatedAt    time.Time       `gorm:"column:created_at;not null;default:now()" json:"createdAt"`
	UpdatedAt    time.Time       `gorm:"column:updated_at;not null;default:now()" json:"updatedAt"`
}

func (UserResource) TableName() string { return "user_resources" }
