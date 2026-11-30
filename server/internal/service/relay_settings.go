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

var hostPatternRegexp = regexp.MustCompile(`^[a-z0-9.-]+$`)

// RelaySettings 是管理员可维护的中转站配置，存在 shared_configs(config_key='moai')。
// env 只作为首次部署的默认值，后台保存后以数据库为准，不需要重启。
type RelaySettings struct {
	BaseURL    string `json:"baseUrl"`
	ConsoleURL string `json:"consoleUrl"`
	// HostPatterns 是逗号分隔的渠道域名匹配规则，例如 "*.moai.wiki,*.xigua.com,direct.liulian.com"。
	HostPatterns string `json:"hostPatterns"`
}

// storedRelaySettings 兼容早期只存 hostSuffix 的 JSON。
type storedRelaySettings struct {
	BaseURL      string `json:"baseUrl"`
	ConsoleURL   string `json:"consoleUrl"`
	HostPatterns string `json:"hostPatterns"`
	HostSuffix   string `json:"hostSuffix"`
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
		var stored storedRelaySettings
		if json.Unmarshal([]byte(raw), &stored) == nil {
			patterns := stored.HostPatterns
			if strings.TrimSpace(patterns) == "" {
				patterns = stored.HostSuffix
			}
			settings = normalizeRelaySettings(RelaySettings{
				BaseURL:      stored.BaseURL,
				ConsoleURL:   stored.ConsoleURL,
				HostPatterns: patterns,
			})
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
	if settings.HostPatterns == "" {
		return RelaySettings{}, errors.New("渠道域名匹配不能为空")
	}
	for _, pattern := range strings.Split(settings.HostPatterns, ",") {
		value := strings.TrimPrefix(pattern, "*.")
		if value == "" || !hostPatternRegexp.MatchString(value) {
			return RelaySettings{}, errors.New("渠道域名匹配只能包含字母、数字、点和短横线，多个用英文逗号分隔")
		}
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
	settings.HostPatterns = normalizeHostPatterns(settings.HostPatterns)
	if settings.ConsoleURL == "" && settings.BaseURL != "" {
		settings.ConsoleURL = settings.BaseURL + "/console/log"
	}
	return settings
}

// normalizeHostPatterns 统一大小写、去掉空项；保留用户填写的 "*." 前缀便于阅读，
// 匹配时会按后缀处理，所以 "*.moai.wiki" 和 "moai.wiki" 效果一致。
func normalizeHostPatterns(raw string) string {
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		value := strings.ToLower(strings.TrimSpace(part))
		if value == "" {
			continue
		}
		out = append(out, value)
	}
	return strings.Join(out, ",")
}
