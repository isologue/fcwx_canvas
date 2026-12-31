package service

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"
)

// siteConfigKey 是 shared_configs 里存站点外观配置的键。
const siteConfigKey = "site"

// SiteService 维护站点外观配置（Logo 与当前活动主题）。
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
	LogoURL     string            `json:"logoUrl"`
	ThemeID     string            `json:"themeId"`
	Backgrounds map[string]string `json:"backgrounds"`
}

const defaultSiteTheme = "default"

// validSiteTheme 与前端 siteThemes 预设一致，只接受受控主题，不执行外部 CSS/JS。
func validSiteTheme(id string) bool {
	switch id {
	case defaultSiteTheme, "new-year", "new-years-eve", "christmas", "dragon-boat":
		return true
	default:
		return false
	}
}

func normalizeSiteTheme(id string) string {
	if validSiteTheme(id) {
		return id
	}
	return defaultSiteTheme
}

func (s *SiteService) Read() (SiteSettings, error) {
	var raw string
	if err := s.db.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = ? LIMIT 1`, siteConfigKey).Scan(&raw).Error; err != nil {
		return SiteSettings{}, err
	}
	var stored struct {
		SiteSettings
		BackgroundDigests map[string]string `json:"backgroundDigests"`
	}
	stored.ThemeID = defaultSiteTheme
	if strings.TrimSpace(raw) != "" && raw != "null" {
		if err := json.Unmarshal([]byte(raw), &stored); err != nil {
			return SiteSettings{ThemeID: defaultSiteTheme, Backgrounds: map[string]string{}}, nil
		}
	}
	stored.ThemeID = normalizeSiteTheme(stored.ThemeID)
	stored.Backgrounds = backgroundURLs(stored.BackgroundDigests)
	return stored.SiteSettings, nil
}

func (s *SiteService) Write(settings SiteSettings) (SiteSettings, error) {
	logoURL := strings.TrimSpace(settings.LogoURL)
	if logoURL != "" && !strings.HasPrefix(logoURL, "/") && !strings.HasPrefix(logoURL, "http://") && !strings.HasPrefix(logoURL, "https://") {
		return SiteSettings{}, errors.New("Logo 地址格式不正确")
	}
	return s.writePatch(map[string]string{"logoUrl": logoURL})
}

func (s *SiteService) WriteTheme(themeID string) (SiteSettings, error) {
	if !validSiteTheme(themeID) {
		return SiteSettings{}, errors.New("未知的站点主题")
	}
	return s.writePatch(map[string]string{"themeId": themeID})
}

// 独立保存 Logo、活动主题，原子合并 JSONB，避免并发编辑互相覆盖。
func (s *SiteService) writePatch(patch map[string]string) (SiteSettings, error) {
	payload, err := json.Marshal(patch)
	if err != nil {
		return SiteSettings{}, err
	}
	if err := s.db.Exec(
		`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at)
		 VALUES (?, ?::jsonb, '{}'::jsonb, NOW())
		 ON CONFLICT (config_key) DO UPDATE SET
		   config_json = (CASE WHEN jsonb_typeof(shared_configs.config_json) = 'object'
		     THEN shared_configs.config_json ELSE '{}'::jsonb END) || EXCLUDED.config_json,
		   updated_at = NOW()`,
		siteConfigKey, string(payload),
	).Error; err != nil {
		return SiteSettings{}, err
	}
	return s.Read()
}
