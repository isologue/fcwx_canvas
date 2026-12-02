package service

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

const showcaseSettingsKey = "showcase_settings"

// ShowcaseSettings 是首页作品轮换配置。
type ShowcaseSettings struct {
	PromptBatchHours int `json:"promptBatchHours"`
}

// Settings 读取作品轮换配置。
func (s *ShowcaseService) Settings() (ShowcaseSettings, error) {
	var raw string
	if err := s.db.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = ? LIMIT 1`, showcaseSettingsKey).Scan(&raw).Error; err != nil {
		return ShowcaseSettings{}, err
	}
	settings := ShowcaseSettings{}
	if strings.TrimSpace(raw) != "" && raw != "null" {
		if err := json.Unmarshal([]byte(raw), &settings); err != nil {
			return ShowcaseSettings{}, err
		}
	}
	if settings.PromptBatchHours < 0 {
		settings.PromptBatchHours = 0
	}
	if settings.PromptBatchHours > 720 {
		settings.PromptBatchHours = 720
	}
	return settings, nil
}

// SaveSettings 保存作品轮换配置。
func (s *ShowcaseService) SaveSettings(settings ShowcaseSettings) (ShowcaseSettings, error) {
	if settings.PromptBatchHours < 0 {
		settings.PromptBatchHours = 0
	}
	if settings.PromptBatchHours > 720 {
		settings.PromptBatchHours = 720
	}
	payload, err := json.Marshal(settings)
	if err != nil {
		return ShowcaseSettings{}, err
	}
	if err := s.db.Exec(`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at)
		 VALUES (?, ?::jsonb, '{}'::jsonb, NOW())
		 ON CONFLICT (config_key) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
		showcaseSettingsKey, string(payload)).Error; err != nil {
		return ShowcaseSettings{}, err
	}
	return settings, nil
}

// ShowcaseService 维护首页的作品展示。
type ShowcaseService struct {
	db      *gorm.DB
	storage *StorageService
}

func NewShowcaseService(db *gorm.DB, storage *StorageService) *ShowcaseService {
	return &ShowcaseService{db: db, storage: storage}
}

// ErrShowcaseImageNotFound 表示该图片没有被任何启用中的作品引用。
var ErrShowcaseImageNotFound = errors.New("图片不存在")

// Image 返回首页作品用到的图片。
//
// 站内图片默认需要登录才能读，作品图必须公开，所以这里先确认该 key
// 确实被某个启用中的作品引用，再按 key 读取，避免变成任意文件公开读。
func (s *ShowcaseService) Image(storageKey string) (*StoredFile, error) {
	key := strings.TrimSpace(storageKey)
	if key == "" {
		return nil, ErrShowcaseImageNotFound
	}
	var count int64
	if err := s.db.Model(&model.ShowcaseItem{}).
		Where("enabled = ? AND image_url LIKE ?", true, "%"+key+"%").
		Count(&count).Error; err != nil {
		return nil, err
	}
	if count == 0 {
		return nil, ErrShowcaseImageNotFound
	}
	return s.storage.ReadAny(key)
}

// ShowcaseInput 是管理后台提交的作品结构。
type ShowcaseInput struct {
	ID          string   `json:"id"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	ImageURL    string   `json:"imageUrl"`
	MediaType   string   `json:"mediaType"`
	Tags        []string `json:"tags"`
	SortOrder   int      `json:"sortOrder"`
	Enabled     *bool    `json:"enabled"`
}

// ListPublic 返回首页要展示的作品：只含启用的，按排序值升序。
func (s *ShowcaseService) ListPublic() ([]model.ShowcaseItem, error) {
	items := make([]model.ShowcaseItem, 0)
	err := s.db.Where("enabled = ?", true).Order("sort_order ASC, created_at ASC").Find(&items).Error
	return items, err
}

// ListAdmin 返回全部作品，含停用的。
func (s *ShowcaseService) ListAdmin() ([]model.ShowcaseItem, error) {
	items := make([]model.ShowcaseItem, 0)
	err := s.db.Order("sort_order ASC, created_at ASC").Find(&items).Error
	return items, err
}

func (s *ShowcaseService) Save(input ShowcaseInput) (*model.ShowcaseItem, error) {
	imageURL := strings.TrimSpace(input.ImageURL)
	if imageURL == "" {
		return nil, errors.New("请先上传作品图片或填写图片地址")
	}

	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = newID()
	}

	tags := make([]string, 0, len(input.Tags))
	for _, tag := range input.Tags {
		value := strings.TrimSpace(tag)
		if value != "" {
			tags = append(tags, value)
		}
	}
	item := model.ShowcaseItem{
		ID:          id,
		Title:       strings.TrimSpace(input.Title),
		Description: strings.TrimSpace(input.Description),
		ImageURL:    imageURL,
		MediaType:   normalizeShowcaseMediaType(input.MediaType, imageURL),
		Tags:        tags,
		SortOrder:   input.SortOrder,
		Enabled:     enabled,
	}

	var existing model.ShowcaseItem
	if s.db.Where("id = ?", id).First(&existing).Error == nil {
		/*
		 * 必须用 struct + Select 更新：map 更新不会应用 tags 上的 serializer:json
		 * （Create(map) 还会反过来把 jsonb 直接 Scan 进 []string 而报错），
		 * 而 Select 又能强制写入 enabled=false、sort_order=0 这类零值。
		 */
		if err := s.db.Model(&item).Where("id = ?", id).
			Select("title", "description", "image_url", "media_type", "tags", "sort_order", "enabled", "updated_at").
			Updates(&item).Error; err != nil {
			return nil, err
		}
	} else if err := s.db.Create(&item).Error; err != nil {
		return nil, err
	}

	return &item, nil
}

func (s *ShowcaseService) Delete(id string) error {
	return s.db.Where("id = ?", id).Delete(&model.ShowcaseItem{}).Error
}

// Reorder 按传入顺序重排，数组下标即新的排序值。
func (s *ShowcaseService) Reorder(ids []string) error {
	return s.db.Transaction(func(tx *gorm.DB) error {
		for index, id := range ids {
			if strings.TrimSpace(id) == "" {
				continue
			}
			if err := tx.Model(&model.ShowcaseItem{}).Where("id = ?", id).Update("sort_order", index).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

// normalizeShowcaseMediaType 归一化作品类型：没传时按扩展名猜，默认图片。
func normalizeShowcaseMediaType(value, imageURL string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	if value == "image" || value == "video" {
		return value
	}
	lower := strings.ToLower(imageURL)
	for _, suffix := range []string{".mp4", ".webm", ".mov", ".m4v"} {
		if strings.HasSuffix(lower, suffix) {
			return "video"
		}
	}
	return "image"
}
