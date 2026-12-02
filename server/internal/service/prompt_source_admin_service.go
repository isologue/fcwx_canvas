package service

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

var (
	ErrPromptSourceNotFound = errors.New("提示词来源不存在")
	ErrPromptSourceName     = errors.New("来源名称不能为空")
	ErrPromptSourceURL      = errors.New("JSON URL 无效")
	ErrPromptSourceHomepage = errors.New("来源主页 URL 无效")
)

// promptSourceConfigKey 是 shared_configs 里存提示词来源配置的键。
const promptSourceConfigKey = "prompt_sources"

// 自动同步间隔只允许这几个值，避免用户填出奇怪频率。
var allowedPromptSourceIntervals = map[int]bool{0: true, 30: true, 60: true, 360: true, 1440: true}

// defaultPromptSources 是空库首次打开提示词配置时的内置来源。
func defaultPromptSources() []model.PromptSource {
	const registryBase = "https://raw.githubusercontent.com/yukkcat/image-prompts/main/dist/sources/"
	return []model.PromptSource{
		{ID: "tigerowo-gpt-image-2-prompts", Name: "Tigerowo GPT Image 2", URL: "/prompts/tigerowo-gpt-image-2-prompts.json", Homepage: "https://github.com/tigerowo/awesome-gpt-image-2-prompts", Enabled: true, BuiltIn: true},
		{ID: "banana-prompt-quicker", Name: "Banana Prompt Quicker", URL: registryBase + "banana-prompt-quicker.json", Homepage: "https://glidea.github.io/banana-prompt-quicker/", Enabled: true, BuiltIn: true},
		{ID: "davidwu-gpt-image2-prompts", Name: "DavidWu GPT Image 2", URL: registryBase + "davidwu-gpt-image2-prompts.json", Homepage: "https://github.com/davidwuw0811-boop/awesome-gpt-image2-prompts", Enabled: true, BuiltIn: true},
		{ID: "freestylefly-gpt-image-2", Name: "Freestylefly GPT Image 2", URL: registryBase + "freestylefly-gpt-image-2.json", Homepage: "https://github.com/freestylefly/awesome-gpt-image-2", Enabled: true, BuiltIn: true},
		{ID: "awesome-gpt-image", Name: "Awesome GPT Image", URL: registryBase + "awesome-gpt-image.json", Homepage: "https://github.com/ZeroLu/awesome-gpt-image", Enabled: true, BuiltIn: true},
		{ID: "awesome-gpt4o-image-prompts", Name: "Awesome GPT-4o", URL: registryBase + "awesome-gpt4o-image-prompts.json", Homepage: "https://github.com/ImgEdify/Awesome-GPT4o-Image-Prompts", Enabled: true, BuiltIn: true},
		{ID: "youmind-gpt-image-2", Name: "YouMind GPT Image 2", URL: registryBase + "youmind-gpt-image-2.json", Homepage: "https://github.com/YouMind-OpenLab/awesome-gpt-image-2", Enabled: true, BuiltIn: true},
		{ID: "youmind-nano-banana-pro", Name: "YouMind Nano Banana Pro", URL: registryBase + "youmind-nano-banana-pro.json", Homepage: "https://github.com/YouMind-OpenLab/awesome-nano-banana-pro-prompts", Enabled: true, BuiltIn: true},
	}
}

// PromptSourceAdminService 维护提示词来源配置。
//
// 配置整体存在 shared_configs 的一条 JSON 里，因此这里的每个操作都是
// 「读出整份 → 改一处 → 写回」，并用事务锁避免并发覆盖。
type PromptSourceAdminService struct {
	db *gorm.DB
}

func NewPromptSourceAdminService(db *gorm.DB) *PromptSourceAdminService {
	return &PromptSourceAdminService{db: db}
}

// Settings 读取完整配置。
func (s *PromptSourceAdminService) Settings() (*model.PromptSourceSettings, error) {
	var settings *model.PromptSourceSettings
	err := s.db.Transaction(func(tx *gorm.DB) error {
		current, err := readPromptSourceSettings(tx)
		if err != nil {
			return err
		}
		settings = current
		return nil
	})
	return settings, err
}

// readPromptSourceSettings 读取并补默认值，保证字段不为 nil。
func readPromptSourceSettings(tx *gorm.DB) (*model.PromptSourceSettings, error) {
	var raw string
	if err := tx.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = ? LIMIT 1`, promptSourceConfigKey).
		Scan(&raw).Error; err != nil {
		return nil, err
	}
	settings := &model.PromptSourceSettings{
		Sources:  []model.PromptSource{},
		Statuses: map[string]model.PromptSourceStatus{},
	}
	if strings.TrimSpace(raw) == "" || raw == "null" {
		// 全新库没有配置行时给出一个可直接同步的内置来源，避免提示词库永远为空。
		settings.Sources = defaultPromptSources()
		return settings, nil
	}
	if err := json.Unmarshal([]byte(raw), settings); err != nil {
		return nil, fmt.Errorf("解析提示词来源配置失败: %w", err)
	}
	normalizePromptSourceSettings(settings)
	return settings, nil
}

// normalizePromptSourceSettings 补齐字段，并修复旧版本同步状态写回时把来源列表清空的问题。
func normalizePromptSourceSettings(settings *model.PromptSourceSettings) {
	if settings.Sources == nil {
		settings.Sources = []model.PromptSource{}
	}
	if settings.Statuses == nil {
		settings.Statuses = map[string]model.PromptSourceStatus{}
	}
	if len(settings.Sources) == 0 && len(settings.Statuses) > 0 {
		settings.Sources = defaultPromptSources()
	}
}

// writePromptSourceSettings 写回整份配置。
func writePromptSourceSettings(tx *gorm.DB, settings *model.PromptSourceSettings) error {
	payload, err := json.Marshal(settings)
	if err != nil {
		return err
	}
	// 全新库没有 prompt_sources 行，必须 upsert；只 UPDATE 会静默丢配置。
	return tx.Exec(`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at)
		 VALUES (?, ?::jsonb, '{}'::jsonb, NOW())
		 ON CONFLICT (config_key) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
		promptSourceConfigKey, string(payload)).Error
}

// normalizeSource 统一 trim 并校验，同时保证新来源有 id。
func normalizeSource(input model.PromptSource) (model.PromptSource, error) {
	source := model.PromptSource{
		ID:       strings.TrimSpace(input.ID),
		Name:     strings.TrimSpace(input.Name),
		URL:      strings.TrimSpace(input.URL),
		Homepage: strings.TrimSpace(input.Homepage),
		Enabled:  input.Enabled,
		// 新增来源一律不算内置，内置标记只由预置数据带出来。
		BuiltIn: input.BuiltIn,
	}
	if source.ID == "" {
		source.ID = newID()
	}
	if source.Name == "" {
		return source, ErrPromptSourceName
	}
	if !validPromptSourceURL(source.URL) {
		return source, ErrPromptSourceURL
	}
	if source.Homepage != "" && !isHTTPURL(source.Homepage) {
		return source, ErrPromptSourceHomepage
	}
	return source, nil
}

// validPromptSourceURL 允许站内路径与 http(s) 地址。
func validPromptSourceURL(value string) bool {
	return strings.HasPrefix(value, "/prompts/") || isHTTPURL(value)
}

func isHTTPURL(value string) bool {
	parsed, err := url.Parse(value)
	if err != nil {
		return false
	}
	return parsed.Scheme == "http" || parsed.Scheme == "https"
}

// SaveSource 新增或更新一个来源。
func (s *PromptSourceAdminService) SaveSource(input model.PromptSource) (*model.PromptSource, error) {
	normalized, err := normalizeSource(input)
	if err != nil {
		return nil, err
	}

	var saved model.PromptSource
	err = s.db.Transaction(func(tx *gorm.DB) error {
		settings, err := readPromptSourceSettings(tx)
		if err != nil {
			return err
		}
		replaced := false
		for index := range settings.Sources {
			if settings.Sources[index].ID == normalized.ID {
				// 保留原有的内置标记，避免编辑后变成"自定义来源"。
				normalized.BuiltIn = settings.Sources[index].BuiltIn
				settings.Sources[index] = normalized
				replaced = true
				break
			}
		}
		if !replaced {
			settings.Sources = append(settings.Sources, normalized)
		}
		if _, ok := settings.Statuses[normalized.ID]; !ok {
			settings.Statuses[normalized.ID] = model.PromptSourceStatus{SourceID: normalized.ID}
		}
		if err := writePromptSourceSettings(tx, settings); err != nil {
			return err
		}
		// 改名后同步更新已入库资源的来源显示名。
		if err := tx.Exec(`UPDATE prompt_resources SET source_name = ?, updated_at = NOW() WHERE source_id = ?`,
			normalized.Name, normalized.ID).Error; err != nil {
			return err
		}
		saved = normalized
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &saved, nil
}

// UpdateEnabled 启用或停用一个来源。
func (s *PromptSourceAdminService) UpdateEnabled(id string, enabled bool) (*model.PromptSourceSettings, error) {
	return s.mutate(func(settings *model.PromptSourceSettings) error {
		for index := range settings.Sources {
			if settings.Sources[index].ID == id {
				settings.Sources[index].Enabled = enabled
				return nil
			}
		}
		return ErrPromptSourceNotFound
	})
}

// UpdateSchedule 设置自动同步间隔，非法值回落到 30 分钟。
func (s *PromptSourceAdminService) UpdateSchedule(intervalMinutes int) (*model.PromptSourceSettings, error) {
	if !allowedPromptSourceIntervals[intervalMinutes] {
		intervalMinutes = 30
	}
	return s.mutate(func(settings *model.PromptSourceSettings) error {
		settings.Schedule.IntervalMinutes = intervalMinutes
		return nil
	})
}

// UpdatePublicHomepage 控制是否允许未登录访客在首页看到提示词封面。
func (s *PromptSourceAdminService) UpdatePublicHomepage(public bool) (*model.PromptSourceSettings, error) {
	return s.mutate(func(settings *model.PromptSourceSettings) error {
		settings.PublicHomepage = public
		return nil
	})
}

// mutate 在事务里读改写整份配置。
func (s *PromptSourceAdminService) mutate(mutator func(settings *model.PromptSourceSettings) error) (*model.PromptSourceSettings, error) {
	var result *model.PromptSourceSettings
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var raw string
		// FOR UPDATE 保证并发修改不会互相覆盖。
		if err := tx.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = ? LIMIT 1 FOR UPDATE`, promptSourceConfigKey).
			Scan(&raw).Error; err != nil {
			return err
		}
		settings := &model.PromptSourceSettings{Sources: []model.PromptSource{}, Statuses: map[string]model.PromptSourceStatus{}}
		if strings.TrimSpace(raw) == "" || raw == "null" {
			// 与 readPromptSourceSettings 保持一致：空库先带出默认来源，避免同步状态写回时把来源清空。
			settings.Sources = defaultPromptSources()
		} else if err := json.Unmarshal([]byte(raw), settings); err != nil {
			return err
		}
		normalizePromptSourceSettings(settings)
		if err := mutator(settings); err != nil {
			return err
		}
		if err := writePromptSourceSettings(tx, settings); err != nil {
			return err
		}
		result = settings
		return nil
	})
	return result, err
}

// Replace 整体导入来源列表，并删除不在列表里的来源资源。
func (s *PromptSourceAdminService) Replace(sources []model.PromptSource, schedule model.PromptSourceSchedule) (*model.PromptSourceSettings, error) {
	normalized := make([]model.PromptSource, 0, len(sources))
	for _, item := range sources {
		source, err := normalizeSource(item)
		if err != nil {
			return nil, err
		}
		normalized = append(normalized, source)
	}

	var result *model.PromptSourceSettings
	err := s.db.Transaction(func(tx *gorm.DB) error {
		current, err := readPromptSourceSettings(tx)
		if err != nil {
			return err
		}
		statuses := make(map[string]model.PromptSourceStatus, len(normalized))
		ids := make([]string, 0, len(normalized))
		for _, source := range normalized {
			ids = append(ids, source.ID)
			if existing, ok := current.Statuses[source.ID]; ok {
				statuses[source.ID] = existing
			} else {
				statuses[source.ID] = model.PromptSourceStatus{SourceID: source.ID}
			}
		}

		// 导入即覆盖：不在新列表里的来源，其资源一并清掉。
		if len(ids) > 0 {
			if err := tx.Exec(`DELETE FROM prompt_resources WHERE NOT (source_id IN ?)`, ids).Error; err != nil {
				return err
			}
		} else if err := tx.Exec(`DELETE FROM prompt_resources`).Error; err != nil {
			return err
		}

		settings := &model.PromptSourceSettings{Sources: normalized, Schedule: schedule, Statuses: statuses}
		if err := writePromptSourceSettings(tx, settings); err != nil {
			return err
		}
		result = settings
		return nil
	})
	return result, err
}

// Delete 删除来源，同时物理删除它的全部提示词资源。
func (s *PromptSourceAdminService) Delete(id string) error {
	return s.db.Transaction(func(tx *gorm.DB) error {
		settings, err := readPromptSourceSettings(tx)
		if err != nil {
			return err
		}
		found := false
		kept := make([]model.PromptSource, 0, len(settings.Sources))
		for _, source := range settings.Sources {
			if source.ID == id {
				found = true
				continue
			}
			kept = append(kept, source)
		}
		if !found {
			return ErrPromptSourceNotFound
		}
		settings.Sources = kept
		delete(settings.Statuses, id)
		if err := tx.Exec(`DELETE FROM prompt_resources WHERE source_id = ?`, id).Error; err != nil {
			return err
		}
		return writePromptSourceSettings(tx, settings)
	})
}

// UpdateStatus 记录一次同步结果，供同步流程回写。
func (s *PromptSourceAdminService) UpdateStatus(status model.PromptSourceStatus, updateSchedule bool) error {
	_, err := s.mutate(func(settings *model.PromptSourceSettings) error {
		settings.Statuses[status.SourceID] = status
		if updateSchedule {
			settings.Schedule.LastFetchedAt = status.LastSyncAt
		}
		return nil
	})
	return err
}
