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

// ModelView 是用户可选的模型，只暴露名称、能力与点数。
type ModelView struct {
	ID           string   `json:"id"`
	ChannelID    string   `json:"channelId"`
	ModelName    string   `json:"modelName"`
	DisplayName  string   `json:"displayName"`
	Capabilities []string `json:"capabilities"`
	CreditCost   int64    `json:"creditCost"`
	Enabled      bool     `json:"enabled"`
	SortOrder    int      `json:"sortOrder"`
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
			Capabilities: m.Capabilities,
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
			ReferenceImageRequestFormat: normalizeReferenceImageRequestFormat(ch.ReferenceImageRequestFormat),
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
		ReferenceImageRequestFormat: normalizeReferenceImageRequestFormat(input.ReferenceImageRequestFormat),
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
	ID           string   `json:"id"`
	ChannelID    string   `json:"channelId"`
	ModelName    string   `json:"modelName"`
	DisplayName  string   `json:"displayName"`
	Capabilities []string `json:"capabilities"`
	CreditCost   int64    `json:"creditCost"`
	Enabled      *bool    `json:"enabled"`
	SortOrder    int      `json:"sortOrder"`
}

func (s *ChannelService) SaveModel(input ModelInput) error {
	modelName := strings.TrimSpace(input.ModelName)
	if modelName == "" {
		return errors.New("模型名称不能为空")
	}
	if strings.TrimSpace(input.ChannelID) == "" {
		return errors.New("必须归属某个渠道")
	}
	capabilities, ok := normalizeCapabilities(input.Capabilities)
	if !ok {
		return errors.New("能力类型不合法，至少选择一个")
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
		Capabilities: capabilities,
		CreditCost:  input.CreditCost,
		Enabled:     enabled,
		SortOrder:   input.SortOrder,
	}
	// 同理，enabled=false 与 credit_cost=0 都要显式写入，避免被默认值覆盖。
	// capabilities 走的是 map，GORM 不会在这里应用 serializer:json，
	// 必须自己序列化成字符串，否则 []string 会被驱动当成无法写入的值而丢掉。
	capabilitiesJSON, err := json.Marshal(row.Capabilities)
	if err != nil {
		return err
	}
	updates := map[string]any{
		"channel_id":   row.ChannelID,
		"model_name":   row.ModelName,
		"display_name": row.DisplayName,
		"capabilities": string(capabilitiesJSON),
		"credit_cost":  row.CreditCost,
		"enabled":      row.Enabled,
		"sort_order":   row.SortOrder,
		"updated_at":   time.Now(),
	}
	var existing model.ChannelModel
	if s.db.Where("id = ?", id).First(&existing).Error == nil {
		if err := s.db.Model(&model.ChannelModel{}).Where("id = ?", id).Updates(updates).Error; err != nil {
			return err
		}
		// 能力可能变了，引用这个模型的用户模型要重算能力并集。
		return SyncUserModelCapabilitiesForChannelModel(s.db, id)
	}
	/*
	 * 新增走显式 INSERT：
	 * 1) Create(map) 在 Postgres 下会带 RETURNING 把整行扫回来，jsonb 的 capabilities 被当成
	 *    []byte 直接塞进 []string，绕过 serializer:json，报 "unsupported Scan ... into type *[]string"；
	 * 2) Create(&struct) 虽然能带上序列化，但 enabled / credit_cost 有 default 标签，
	 *    零值会被省略、被数据库默认值覆盖（传 false 也变成 true）。
	 * 直接写 SQL 两个问题都没有。
	 */
	now := time.Now()
	if err := s.db.Exec(
		`INSERT INTO channel_models
			(id, channel_id, model_name, display_name, capabilities, credit_cost, enabled, sort_order, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?)`,
		row.ID, row.ChannelID, row.ModelName, row.DisplayName, string(capabilitiesJSON), row.CreditCost, row.Enabled, row.SortOrder, now, now,
	).Error; err != nil {
		return err
	}
	return SyncUserModelCapabilitiesForChannelModel(s.db, id)
}

func (s *ChannelService) DeleteModel(id string) error {
	var row model.ChannelModel
	if err := s.db.Where("id = ?", id).First(&row).Error; err != nil {
		return err
	}
	if err := s.db.Where("id = ?", id).Delete(&model.ChannelModel{}).Error; err != nil {
		return err
	}
	// 删掉一行后把剩下的序号重排成 0..n-1，避免排序出现空洞。
	if err := s.renumberModels(row.ChannelID); err != nil {
		return err
	}
	return nil
}

// renumberModels 按当前排序重写 sort_order，让序号始终连续。
func (s *ChannelService) renumberModels(channelID string) error {
	var models []model.ChannelModel
	if err := s.db.Where("channel_id = ?", channelID).Order("sort_order ASC, created_at ASC").Find(&models).Error; err != nil {
		return err
	}
	for index, item := range models {
		if item.SortOrder == index {
			continue
		}
		if err := s.db.Model(&model.ChannelModel{}).Where("id = ?", item.ID).Update("sort_order", index).Error; err != nil {
			return err
		}
	}
	return nil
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

// normalizeCapabilities 去重并剔除非法值；一个合法能力都不剩时返回 false。
func normalizeCapabilities(input []string) ([]string, bool) {
	seen := make(map[string]bool, len(input))
	out := make([]string, 0, len(input))
	for _, item := range input {
		value := strings.TrimSpace(item)
		if !validCapability(value) || seen[value] {
			continue
		}
		seen[value] = true
		out = append(out, value)
	}
	if len(out) == 0 {
		return nil, false
	}
	return out, true
}

// normalizeReferenceImageRequestFormat 只认 form-data，其余（含历史值 json）一律按 url 处理。
func normalizeReferenceImageRequestFormat(value string) string {
	if strings.TrimSpace(value) == "form-data" {
		return "form-data"
	}
	return "url"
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

// legacyModel 是旧配置里的模型结构，能力可能还是单值。
type legacyModel struct {
	Name         string   `json:"name"`
	Capability   string   `json:"capability"`
	Capabilities []string `json:"capabilities"`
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
			ReferenceImageRequestFormat: normalizeReferenceImageRequestFormat(legacy.ReferenceImageRequestFormat),
			Enabled:                     true,
			SortOrder:                   index,
		}
		if err := s.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
			return migrated, err
		}

		for modelIndex, legacyModel := range legacy.Models {
			// 旧配置里能力是单值，新结构是数组，这里统一转换。
			capabilityList := legacyModel.Capabilities
			if len(capabilityList) == 0 && validCapability(legacyModel.Capability) {
				capabilityList = []string{legacyModel.Capability}
			}
			capabilities, ok := normalizeCapabilities(capabilityList)
			if !ok {
				capabilities = []string{model.CapabilityText}
			}
			item := model.ChannelModel{
				ID:           newID(),
				ChannelID:    legacy.ID,
				ModelName:    legacyModel.Name,
				DisplayName:  legacyModel.Name,
				Capabilities: capabilities,
				Enabled:      true,
				SortOrder:    modelIndex,
			}
			if err := s.db.Create(&item).Error; err != nil {
				return migrated, err
			}
		}
		migrated++
	}
	return migrated, nil
}
