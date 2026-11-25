package service

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/infinite-canvas/server/internal/crypto"
	"github.com/infinite-canvas/server/internal/model"
)

var (
	ErrChannelNotFound = errors.New("渠道不存在")
	ErrModelNotFound   = errors.New("模型不存在")
)

type ChannelService struct {
	db     *gorm.DB
	cipher *crypto.Cipher
}

func NewChannelService(db *gorm.DB, cipher *crypto.Cipher) *ChannelService {
	return &ChannelService{db: db, cipher: cipher}
}

// ChannelView 是下发前端的渠道结构，绝不包含 apiKey。
type ChannelView struct {
	ID                          string       `json:"id"`
	Name                        string       `json:"name"`
	BaseURL                     string       `json:"baseUrl"`
	APIFormat                   string       `json:"apiFormat"`
	APIFormatMode               string       `json:"apiFormatMode"`
	ImageResponseFormat         string       `json:"imageResponseFormat"`
	ReferenceImageRequestFormat string       `json:"referenceImageRequestFormat"`
	Enabled                     bool         `json:"enabled"`
	SortOrder                   int          `json:"sortOrder"`
	// HasAPIKey 只暴露"是否已配置"，前端无法据此还原密钥。
	HasAPIKey bool           `json:"hasApiKey"`
	Models    []ModelView    `json:"models"`
}

// ModelView 是用户可选的模型，只暴露名称、能力与点数，不暴露脚本。
type ModelView struct {
	ID          string `json:"id"`
	ChannelID   string `json:"channelId"`
	ModelName   string `json:"modelName"`
	DisplayName string `json:"displayName"`
	Capability  string `json:"capability"`
	CreditCost  int64  `json:"creditCost"`
	Enabled     bool   `json:"enabled"`
	SortOrder   int    `json:"sortOrder"`
}

// ListForUser 返回用户可见的模型清单：只含启用渠道下的启用模型。
func (s *ChannelService) ListForUser() ([]ChannelView, error) {
	var channels []model.Channel
	if err := s.db.Where("enabled = ?", true).Order("sort_order ASC, created_at ASC").Find(&channels).Error; err != nil {
		return nil, err
	}
	return s.attachModels(channels, true)
}

// ListForAdmin 返回全部渠道（含停用），供管理后台维护。
func (s *ChannelService) ListForAdmin() ([]ChannelView, error) {
	var channels []model.Channel
	if err := s.db.Order("sort_order ASC, created_at ASC").Find(&channels).Error; err != nil {
		return nil, err
	}
	return s.attachModels(channels, false)
}

func (s *ChannelService) attachModels(channels []model.Channel, onlyEnabled bool) ([]ChannelView, error) {
	if len(channels) == 0 {
		return []ChannelView{}, nil
	}

	ids := make([]string, 0, len(channels))
	for _, ch := range channels {
		ids = append(ids, ch.ID)
	}

	query := s.db.Where("channel_id IN ?", ids)
	if onlyEnabled {
		query = query.Where("enabled = ?", true)
	}
	var models []model.ChannelModel
	if err := query.Order("sort_order ASC, created_at ASC").Find(&models).Error; err != nil {
		return nil, err
	}

	byChannel := map[string][]ModelView{}
	for _, m := range models {
		byChannel[m.ChannelID] = append(byChannel[m.ChannelID], ModelView{
			ID:          m.ID,
			ChannelID:   m.ChannelID,
			ModelName:   m.ModelName,
			DisplayName: m.DisplayName,
			Capability:  m.Capability,
			CreditCost:  m.CreditCost,
			Enabled:     m.Enabled,
			SortOrder:   m.SortOrder,
		})
	}

	views := make([]ChannelView, 0, len(channels))
	for _, ch := range channels {
		items := byChannel[ch.ID]
		if items == nil {
			items = []ModelView{}
		}
		views = append(views, ChannelView{
			ID:                          ch.ID,
			Name:                        ch.Name,
			BaseURL:                     ch.BaseURL,
			APIFormat:                   ch.APIFormat,
			APIFormatMode:               ch.APIFormatMode,
			ImageResponseFormat:         ch.ImageResponseFormat,
			ReferenceImageRequestFormat: ch.ReferenceImageRequestFormat,
			Enabled:                     ch.Enabled,
			SortOrder:                   ch.SortOrder,
			HasAPIKey:                   ch.APIKeyCipher != "",
			Models:                      items,
		})
	}
	return views, nil
}

// ChannelInput 是管理后台提交的渠道结构，APIKey 为空表示保持原值不变。
type ChannelInput struct {
	ID                          string `json:"id"`
	Name                        string `json:"name"`
	BaseURL                     string `json:"baseUrl"`
	APIKey                      string `json:"apiKey"`
	APIFormat                   string `json:"apiFormat"`
	APIFormatMode               string `json:"apiFormatMode"`
	ImageResponseFormat         string `json:"imageResponseFormat"`
	ReferenceImageRequestFormat string `json:"referenceImageRequestFormat"`
	Enabled                     *bool  `json:"enabled"`
	SortOrder                   int    `json:"sortOrder"`
}

func (s *ChannelService) Save(input ChannelInput) (ChannelView, error) {
	name := strings.TrimSpace(input.Name)
	if name == "" {
		return ChannelView{}, errors.New("渠道名称不能为空")
	}
	if strings.TrimSpace(input.BaseURL) == "" {
		return ChannelView{}, errors.New("Base URL 不能为空")
	}

	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = newID()
	}

	var existing model.Channel
	found := s.db.Where("id = ?", id).First(&existing).Error == nil

	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}

	row := model.Channel{
		ID:                          id,
		Name:                        name,
		BaseURL:                     strings.TrimRight(strings.TrimSpace(input.BaseURL), "/"),
		APIFormat:                   defaultString(input.APIFormat, "openai"),
		APIFormatMode:               defaultString(input.APIFormatMode, "auto"),
		ImageResponseFormat:         defaultString(input.ImageResponseFormat, "url"),
		ReferenceImageRequestFormat: defaultString(input.ReferenceImageRequestFormat, "json"),
		Enabled:                     enabled,
		SortOrder:                   input.SortOrder,
	}

	// 只有显式传入新密钥时才覆盖，留空表示沿用已保存的密文。
	if strings.TrimSpace(input.APIKey) != "" {
		cipherText, err := s.cipher.Encrypt(strings.TrimSpace(input.APIKey))
		if err != nil {
			return ChannelView{}, err
		}
		row.APIKeyCipher = cipherText
	} else if found {
		row.APIKeyCipher = existing.APIKeyCipher
	}

	/*
	 * 不用 Create + OnConflict：GORM 插入时会把 bool 零值（false）当成「未设置」，
	 * 转而套用 tag 里的 default:true，导致停用状态存不进去。
	 * 这里按 id 判断走显式 Update / Create，所有列都由传入值决定。
	 */
	updates := map[string]any{
		"name":                           row.Name,
		"base_url":                       row.BaseURL,
		"api_key_cipher":                 row.APIKeyCipher,
		"api_format":                     row.APIFormat,
		"api_format_mode":                row.APIFormatMode,
		"image_response_format":          row.ImageResponseFormat,
		"reference_image_request_format": row.ReferenceImageRequestFormat,
		"enabled":                        row.Enabled,
		"sort_order":                     row.SortOrder,
		"updated_at":                     time.Now(),
	}
	if found {
		if err := s.db.Model(&model.Channel{}).Where("id = ?", id).Updates(updates).Error; err != nil {
			return ChannelView{}, err
		}
	} else {
		updates["id"] = id
		updates["created_at"] = time.Now()
		if err := s.db.Model(&model.Channel{}).Create(updates).Error; err != nil {
			return ChannelView{}, err
		}
	}

	return s.viewForChannel(row.ID, false)
}

func (s *ChannelService) Delete(id string) error {
	if err := s.db.Where("channel_id = ?", id).Delete(&model.ChannelModel{}).Error; err != nil {
		return err
	}
	return s.db.Where("id = ?", id).Delete(&model.Channel{}).Error
}

// ModelInput 是管理后台提交的模型结构。
type ModelInput struct {
	ID          string `json:"id"`
	ChannelID   string `json:"channelId"`
	ModelName   string `json:"modelName"`
	DisplayName string `json:"displayName"`
	Capability  string `json:"capability"`
	CreditCost  int64  `json:"creditCost"`
	Script      string `json:"script"`
	Enabled     *bool  `json:"enabled"`
	SortOrder   int    `json:"sortOrder"`
}

func (s *ChannelService) SaveModel(input ModelInput) error {
	modelName := strings.TrimSpace(input.ModelName)
	if modelName == "" {
		return errors.New("模型名称不能为空")
	}
	if strings.TrimSpace(input.ChannelID) == "" {
		return errors.New("必须归属某个渠道")
	}
	if !validCapability(input.Capability) {
		return errors.New("能力类型不合法")
	}

	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}

	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = newID()
	}

	row := model.ChannelModel{
		ID:          id,
		ChannelID:   input.ChannelID,
		ModelName:   modelName,
		DisplayName: defaultString(strings.TrimSpace(input.DisplayName), modelName),
		Capability:  input.Capability,
		CreditCost:  input.CreditCost,
		Script:      input.Script,
		Enabled:     enabled,
		SortOrder:   input.SortOrder,
	}
	// 同理，enabled=false 与 credit_cost=0 都要显式写入，避免被默认值覆盖。
	updates := map[string]any{
		"channel_id":   row.ChannelID,
		"model_name":   row.ModelName,
		"display_name": row.DisplayName,
		"capability":   row.Capability,
		"credit_cost":  row.CreditCost,
		"script":       row.Script,
		"enabled":      row.Enabled,
		"sort_order":   row.SortOrder,
		"updated_at":   time.Now(),
	}
	var existing model.ChannelModel
	if s.db.Where("id = ?", id).First(&existing).Error == nil {
		return s.db.Model(&model.ChannelModel{}).Where("id = ?", id).Updates(updates).Error
	}
	updates["id"] = id
	updates["created_at"] = time.Now()
	return s.db.Model(&model.ChannelModel{}).Create(updates).Error
}

func (s *ChannelService) DeleteModel(id string) error {
	return s.db.Where("id = ?", id).Delete(&model.ChannelModel{}).Error
}

// ResolveKey 取出渠道的明文密钥，仅供服务端代理调用上游使用。
func (s *ChannelService) ResolveKey(channelID string) (model.Channel, string, error) {
	var ch model.Channel
	if err := s.db.Where("id = ?", channelID).First(&ch).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ch, "", ErrChannelNotFound
		}
		return ch, "", err
	}
	plain, err := s.cipher.Decrypt(ch.APIKeyCipher)
	if err != nil {
		return ch, "", err
	}
	return ch, plain, nil
}

func (s *ChannelService) viewForChannel(id string, onlyEnabled bool) (ChannelView, error) {
	var ch model.Channel
	if err := s.db.Where("id = ?", id).First(&ch).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ChannelView{}, ErrChannelNotFound
		}
		return ChannelView{}, err
	}
	views, err := s.attachModels([]model.Channel{ch}, onlyEnabled)
	if err != nil {
		return ChannelView{}, err
	}
	return views[0], nil
}

func validCapability(value string) bool {
	switch value {
	case model.CapabilityText, model.CapabilityImage, model.CapabilityVideo, model.CapabilityAudio, model.CapabilityFile:
		return true
	}
	return false
}

func defaultString(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return strings.TrimSpace(value)
}

// --- 旧数据迁移 ---

// legacyChannel 对应 shared_configs.global 里的渠道结构。
type legacyChannel struct {
	ID                          string        `json:"id"`
	Name                        string        `json:"name"`
	APIKey                      string        `json:"apiKey"`
	BaseURL                     string        `json:"baseUrl"`
	APIFormat                   string        `json:"apiFormat"`
	APIFormatMode               string        `json:"apiFormatMode"`
	ImageResponseFormat         string        `json:"imageResponseFormat"`
	ReferenceImageRequestFormat string        `json:"referenceImageRequestFormat"`
	Models                      []legacyModel `json:"models"`
}

type legacyModel struct {
	Name       string `json:"name"`
	Capability string `json:"capability"`
}

// MigrateLegacy 把旧库 config_json 里的渠道搬到 channels/channel_models 并加密密钥。
// 已存在数据时直接跳过，保证重复启动安全。
func (s *ChannelService) MigrateLegacy() (int, error) {
	var count int64
	if err := s.db.Model(&model.Channel{}).Count(&count).Error; err != nil {
		return 0, err
	}
	if count > 0 {
		return 0, nil
	}

	var shared model.SharedConfig
	if err := s.db.Where("config_key = ?", "global").First(&shared).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return 0, nil
		}
		return 0, err
	}

	var payload struct {
		Channels []legacyChannel `json:"channels"`
	}
	if err := json.Unmarshal(shared.ConfigJSON, &payload); err != nil {
		return 0, err
	}
	if len(payload.Channels) == 0 {
		return 0, nil
	}

	migrated := 0
	for index, legacy := range payload.Channels {
		if strings.TrimSpace(legacy.ID) == "" {
			continue
		}
		cipherText := ""
		if strings.TrimSpace(legacy.APIKey) != "" {
			encrypted, err := s.cipher.Encrypt(strings.TrimSpace(legacy.APIKey))
			if err != nil {
				return migrated, err
			}
			cipherText = encrypted
		}

		row := model.Channel{
			ID:                          legacy.ID,
			Name:                        defaultString(legacy.Name, legacy.ID),
			BaseURL:                     strings.TrimRight(strings.TrimSpace(legacy.BaseURL), "/"),
			APIKeyCipher:                cipherText,
			APIFormat:                   defaultString(legacy.APIFormat, "openai"),
			APIFormatMode:               defaultString(legacy.APIFormatMode, "auto"),
			ImageResponseFormat:         defaultString(legacy.ImageResponseFormat, "url"),
			ReferenceImageRequestFormat: defaultString(legacy.ReferenceImageRequestFormat, "json"),
			Enabled:                     true,
			SortOrder:                   index,
		}
		if err := s.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
			return migrated, err
		}

		for modelIndex, legacyModel := range legacy.Models {
			capability := legacyModel.Capability
			if !validCapability(capability) {
				capability = model.CapabilityText
			}
			item := model.ChannelModel{
				ID:          newID(),
				ChannelID:   legacy.ID,
				ModelName:   legacyModel.Name,
				DisplayName: legacyModel.Name,
				Capability:  capability,
				Enabled:     true,
				SortOrder:   modelIndex,
			}
			if err := s.db.Create(&item).Error; err != nil {
				return migrated, err
			}
		}
		migrated++
	}
	return migrated, nil
}