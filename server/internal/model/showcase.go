package model

import "time"

// ShowcaseItem 是首页作品展示的一张卡片，由管理员在后台维护。
type ShowcaseItem struct {
	ID          string    `gorm:"column:id;primaryKey;type:text" json:"id"`
	Title       string    `gorm:"column:title;type:text;not null;default:''" json:"title"`
	Description string    `gorm:"column:description;type:text;not null;default:''" json:"description"`
	ImageURL    string    `gorm:"column:image_url;type:text;not null;default:''" json:"imageUrl"`
	// MediaType 区分图片和视频（image / video），首页据此渲染。
	MediaType   string    `gorm:"column:media_type;type:text;not null;default:''" json:"mediaType"`
	Tags        []string  `gorm:"column:tags;type:jsonb;not null;default:'[]';serializer:json" json:"tags"`
	SortOrder   int       `gorm:"column:sort_order;type:int;not null;default:0" json:"sortOrder"`
	Enabled     bool      `gorm:"column:enabled;type:boolean;not null;default:true" json:"enabled"`
	CreatedAt   time.Time `gorm:"column:created_at;autoCreateTime" json:"createdAt"`
	UpdatedAt   time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updatedAt"`
}

func (ShowcaseItem) TableName() string { return "showcase_items" }