package service

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"
)

// siteConfigKey 是 shared_configs 里存站点外观配置的键。
const siteConfigKey = "site"

// SiteService 维护站点外观配置（目前是 Logo）。
type SiteService struct {
	db      *gorm.DB
	storage *StorageService
}

func NewSiteService(db *gorm.DB, storage *StorageService) *SiteService {
	return &SiteService{db: db, storage: storage}
}

// ErrSiteLogoNotFound 表示该图片不是当前配置的站点 Logo。
var ErrSiteLogoNotFound = errors.New("Logo 不存在")

// Logo 返回站点 Logo 图片。
//
// Logo 需要访客可见，但站内文件默认要登录，所以这里先确认 key 就是配置里的那个，
// 再按 key 读取，避免变成任意文件公开读。
func (s *SiteService) Logo(storageKey string) (*StoredFile, error) {
	key := strings.TrimSpace(storageKey)
	if key == "" {
		return nil, ErrSiteLogoNotFound
	}
	settings, err := s.Read()
	if err != nil {
		return nil, err
	}
	if settings.LogoURL == "" || !strings.Contains(settings.LogoURL, key) {
		return nil, ErrSiteLogoNotFound
	}
	return s.storage.ReadAny(key)
}

type SiteSettings struct {
	// LogoURL 为空时前端回落到内置 logo。
	LogoURL string `json:"logoUrl"`
}

func (s *SiteService) Read() (SiteSettings, error) {
	var raw string
	if err := s.db.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = ? LIMIT 1`, siteConfigKey).Scan(&raw).Error; err != nil {
		return SiteSettings{}, err
	}
	settings := SiteSettings{}
	if strings.TrimSpace(raw) == "" || raw == "null" {
		return settings, nil
	}
	if err := json.Unmarshal([]byte(raw), &settings); err != nil {
		// 配置损坏时按未配置处理，不要让首页因此挂掉。
		return SiteSettings{}, nil
	}
	return settings, nil
}

func (s *SiteService) Write(settings SiteSettings) (SiteSettings, error) {
	logoURL := strings.TrimSpace(settings.LogoURL)
	if logoURL != "" && !strings.HasPrefix(logoURL, "/") && !strings.HasPrefix(logoURL, "http://") && !strings.HasPrefix(logoURL, "https://") {
		return SiteSettings{}, errors.New("Logo 地址格式不正确")
	}
	payload, err := json.Marshal(SiteSettings{LogoURL: logoURL})
	if err != nil {
		return SiteSettings{}, err
	}
	// webdav_json 是 NOT NULL，插入时必须给值；冲突时只更新 config_json，不碰其它字段。
	if err := s.db.Exec(
		`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at)
		 VALUES (?, ?::jsonb, '{}'::jsonb, NOW())
		 ON CONFLICT (config_key) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
		siteConfigKey, string(payload),
	).Error; err != nil {
		return SiteSettings{}, err
	}
	return SiteSettings{LogoURL: logoURL}, nil
}
