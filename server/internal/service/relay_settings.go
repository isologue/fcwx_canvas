package service

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
)

const relaySettingsKey = "moai"

// RelaySettings 是管理员可维护的中转站配置，存在 shared_configs(config_key='moai')。
// env 只作为首次部署的默认值，后台保存后以数据库为准，不需要重启。
type RelaySettings struct {
	BaseURL    string `json:"baseUrl"`
	ConsoleURL string `json:"consoleUrl"`
	HostSuffix string `json:"hostSuffix"`
}

type RelaySettingsService struct {
	db       *gorm.DB
	defaults RelaySettings

	mu       sync.Mutex
	cached   RelaySettings
	cachedAt time.Time
}

func NewRelaySettingsService(db *gorm.DB, defaults RelaySettings) *RelaySettingsService {
	return &RelaySettingsService{db: db, defaults: normalizeRelaySettings(defaults)}
}

// Get 读取当前生效配置，数据库没有配置时回落到 env 默认值。
func (s *RelaySettingsService) Get() RelaySettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.cachedAt.IsZero() && time.Since(s.cachedAt) < 5*time.Second {
		return s.cached
	}
	settings := s.defaults
	var raw string
	if err := s.db.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = ? LIMIT 1`, relaySettingsKey).Scan(&raw).Error; err == nil && strings.TrimSpace(raw) != "" && raw != "null" {
		var stored RelaySettings
		if json.Unmarshal([]byte(raw), &stored) == nil {
			settings = normalizeRelaySettings(stored)
		}
	}
	s.cached, s.cachedAt = settings, time.Now()
	return settings
}

// Save 校验并保存配置；保存后立即刷新缓存，随后请求立即生效。
func (s *RelaySettingsService) Save(input RelaySettings) (RelaySettings, error) {
	settings := normalizeRelaySettings(input)
	if settings.BaseURL == "" {
		return RelaySettings{}, errors.New("中转站 Base URL 不能为空")
	}
	if !regexp.MustCompile(`^https?://`).MatchString(settings.BaseURL) {
		return RelaySettings{}, errors.New("中转站 Base URL 必须以 http:// 或 https:// 开头")
	}
	if settings.ConsoleURL != "" && !regexp.MustCompile(`^https?://`).MatchString(settings.ConsoleURL) {
		return RelaySettings{}, errors.New("后台地址必须以 http:// 或 https:// 开头")
	}
	if !regexp.MustCompile(`^[a-z0-9.-]+$`).MatchString(settings.HostSuffix) {
		return RelaySettings{}, errors.New("域名后缀只能包含字母、数字、点和短横线")
	}
	payload, err := json.Marshal(settings)
	if err != nil {
		return RelaySettings{}, err
	}
	if err := s.db.Exec(
		`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at)
		 VALUES (?, ?::jsonb, '{}'::jsonb, NOW())
		 ON CONFLICT (config_key) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
		relaySettingsKey, string(payload),
	).Error; err != nil {
		return RelaySettings{}, err
	}
	s.mu.Lock()
	s.cached, s.cachedAt = settings, time.Now()
	s.mu.Unlock()
	return settings, nil
}

func normalizeRelaySettings(settings RelaySettings) RelaySettings {
	settings.BaseURL = strings.TrimRight(strings.TrimSpace(settings.BaseURL), "/")
	settings.ConsoleURL = strings.TrimRight(strings.TrimSpace(settings.ConsoleURL), "/")
	settings.HostSuffix = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(settings.HostSuffix)), ".")
	if settings.ConsoleURL == "" && settings.BaseURL != "" {
		settings.ConsoleURL = settings.BaseURL + "/console/log"
	}
	return settings
}
