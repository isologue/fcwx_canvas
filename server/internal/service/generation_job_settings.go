package service

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"gorm.io/gorm"
)

// generationJobConfigKey 是 shared_configs 里存生成任务队列配置的键。
const generationJobConfigKey = "generation_jobs"

// 队列默认值。管理员可以在「管理 → 生成任务」页面调整并即时生效。
const (
	defaultJobMaxConcurrent        = 1314
	defaultJobMaxConcurrentPerUser = 520
	defaultJobQueueTimeoutSeconds  = 600
	defaultJobRunTimeoutSeconds    = 10800
	defaultJobPollIntervalSeconds  = 3
	defaultJobRetentionDays        = 7
	// maxJobConcurrencyLimit 是全站/单用户并发可配置的上限。
	maxJobConcurrencyLimit = 10000
	// maxJobRunTimeoutSeconds 是单任务执行上限可配置的最大值（12 小时）。
	maxJobRunTimeoutSeconds = 43200
	// defaultJobMaxPendingPerUser 是单个用户同时未结束（排队 + 执行中）的任务数上限。
	defaultJobMaxPendingPerUser = 100
	// maxJobPendingLimit 是上述上限可配置的最大值。
	maxJobPendingLimit = 10000
)

// GenerationJobSettings 是生成任务队列的可调参数。
type GenerationJobSettings struct {
	// MaxConcurrent 全站同时执行的任务数上限。
	MaxConcurrent int `json:"maxConcurrent"`
	// MaxConcurrentPerUser 单个用户同时执行的任务数上限。
	MaxConcurrentPerUser int `json:"maxConcurrentPerUser"`
	// MaxPendingPerUser 单个用户同时未结束（排队 + 执行）的任务数上限，防止灌队列。
	MaxPendingPerUser int `json:"maxPendingPerUser"`
	// QueueTimeoutSeconds 排队等待上限，超时按失败处理并退点。
	QueueTimeoutSeconds int `json:"queueTimeoutSeconds"`
	// RunTimeoutSeconds 单个任务执行上限，超时会取消并退点。
	RunTimeoutSeconds int `json:"runTimeoutSeconds"`
	// PollIntervalSeconds 上游异步任务的轮询间隔。
	PollIntervalSeconds int `json:"pollIntervalSeconds"`
	// RetentionDays 已完成任务的记录保留天数，用于清理。
	RetentionDays int `json:"retentionDays"`
}

func defaultGenerationJobSettings() GenerationJobSettings {
	return GenerationJobSettings{
		MaxConcurrent:        defaultJobMaxConcurrent,
		MaxConcurrentPerUser: defaultJobMaxConcurrentPerUser,
		MaxPendingPerUser:    defaultJobMaxPendingPerUser,
		QueueTimeoutSeconds:  defaultJobQueueTimeoutSeconds,
		RunTimeoutSeconds:    defaultJobRunTimeoutSeconds,
		PollIntervalSeconds:  defaultJobPollIntervalSeconds,
		RetentionDays:        defaultJobRetentionDays,
	}
}

// Normalize 补齐缺省值并夹到合理区间，避免管理员填出会让队列卡死的值。
func (s GenerationJobSettings) Normalize() GenerationJobSettings {
	out := s
	if out.MaxConcurrent <= 0 {
		out.MaxConcurrent = defaultJobMaxConcurrent
	}
	if out.MaxConcurrent > maxJobConcurrencyLimit {
		out.MaxConcurrent = maxJobConcurrencyLimit
	}
	if out.MaxConcurrentPerUser <= 0 {
		out.MaxConcurrentPerUser = defaultJobMaxConcurrentPerUser
	}
	if out.MaxConcurrentPerUser > out.MaxConcurrent {
		out.MaxConcurrentPerUser = out.MaxConcurrent
	}
	if out.MaxPendingPerUser <= 0 {
		out.MaxPendingPerUser = defaultJobMaxPendingPerUser
	}
	if out.MaxPendingPerUser > maxJobPendingLimit {
		out.MaxPendingPerUser = maxJobPendingLimit
	}
	if out.QueueTimeoutSeconds <= 0 {
		out.QueueTimeoutSeconds = defaultJobQueueTimeoutSeconds
	}
	if out.QueueTimeoutSeconds > 86400 {
		out.QueueTimeoutSeconds = 86400
	}
	if out.RunTimeoutSeconds < 30 {
		out.RunTimeoutSeconds = defaultJobRunTimeoutSeconds
	}
	if out.RunTimeoutSeconds > maxJobRunTimeoutSeconds {
		out.RunTimeoutSeconds = maxJobRunTimeoutSeconds
	}
	if out.PollIntervalSeconds < 1 {
		out.PollIntervalSeconds = defaultJobPollIntervalSeconds
	}
	if out.PollIntervalSeconds > 60 {
		out.PollIntervalSeconds = 60
	}
	if out.RetentionDays <= 0 {
		out.RetentionDays = defaultJobRetentionDays
	}
	if out.RetentionDays > 365 {
		out.RetentionDays = 365
	}
	return out
}

// Validate 校验管理员提交的原始值，范围为 0 时表示沿用默认值。
func (s GenerationJobSettings) Validate() error {
	if s.MaxConcurrent < 0 || s.MaxConcurrentPerUser < 0 {
		return errors.New("并发数不能为负数")
	}
	if s.MaxConcurrent > maxJobConcurrencyLimit {
		return fmt.Errorf("全站并发上限不能超过 %d", maxJobConcurrencyLimit)
	}
	if s.MaxConcurrentPerUser > maxJobConcurrencyLimit {
		return fmt.Errorf("单用户并发上限不能超过 %d", maxJobConcurrencyLimit)
	}
	if s.MaxPendingPerUser < 0 || s.MaxPendingPerUser > maxJobPendingLimit {
		return fmt.Errorf("单用户未结束任务上限需要在 0-%d 之间", maxJobPendingLimit)
	}
	if s.QueueTimeoutSeconds < 0 || s.QueueTimeoutSeconds > 86400 {
		return errors.New("排队等待上限需要在 0-86400 秒之间")
	}
	if s.RunTimeoutSeconds != 0 && (s.RunTimeoutSeconds < 30 || s.RunTimeoutSeconds > maxJobRunTimeoutSeconds) {
		return fmt.Errorf("单任务执行上限需要在 30-%d 秒之间", maxJobRunTimeoutSeconds)
	}
	if s.PollIntervalSeconds < 0 || s.PollIntervalSeconds > 60 {
		return errors.New("轮询间隔需要在 0-60 秒之间")
	}
	if s.RetentionDays < 0 || s.RetentionDays > 365 {
		return errors.New("记录保留天数需要在 0-365 天之间")
	}
	return nil
}

// GenerationJobSettingsService 读写任务队列配置。
//
// 配置存在 shared_configs，随数据库走；读取走进程内缓存，
// 管理员保存后立刻刷新缓存，执行器下一轮就用新值。
type GenerationJobSettingsService struct {
	db    *gorm.DB
	mu    sync.RWMutex
	cache *GenerationJobSettings
}

func NewGenerationJobSettingsService(db *gorm.DB) *GenerationJobSettingsService {
	return &GenerationJobSettingsService{db: db}
}

func (s *GenerationJobSettingsService) Read() GenerationJobSettings {
	s.mu.RLock()
	if s.cache != nil {
		cached := *s.cache
		s.mu.RUnlock()
		return cached
	}
	s.mu.RUnlock()

	settings := defaultGenerationJobSettings()
	var raw string
	if err := s.db.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = ? LIMIT 1`, generationJobConfigKey).Scan(&raw).Error; err == nil {
		if text := strings.TrimSpace(raw); text != "" && text != "null" {
			parsed := GenerationJobSettings{}
			if json.Unmarshal([]byte(text), &parsed) == nil {
				settings = parsed.Normalize()
			}
		}
	}

	s.mu.Lock()
	s.cache = &settings
	s.mu.Unlock()
	return settings
}

func (s *GenerationJobSettingsService) Write(input GenerationJobSettings) (GenerationJobSettings, error) {
	if err := input.Validate(); err != nil {
		return GenerationJobSettings{}, err
	}
	settings := input.Normalize()
	payload, err := json.Marshal(settings)
	if err != nil {
		return GenerationJobSettings{}, err
	}
	// webdav_json 是 NOT NULL，插入时必须给值；冲突时只更新 config_json。
	if err := s.db.Exec(
		`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at)
		 VALUES (?, ?::jsonb, '{}'::jsonb, NOW())
		 ON CONFLICT (config_key) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
		generationJobConfigKey, string(payload),
	).Error; err != nil {
		return GenerationJobSettings{}, err
	}
	s.mu.Lock()
	s.cache = &settings
	s.mu.Unlock()
	return settings, nil
}
