package service

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

var (
	ErrChannelNotFound    = errors.New("渠道不存在")
	ErrCredentialNotFound = errors.New("密钥不存在")
	ErrModelNotFound      = errors.New("模型不存在")
)

type ChannelService struct {
	db     *gorm.DB
	cipher *crypto.Cipher
}

func NewChannelService(db *gorm.DB, cipher *crypto.Cipher) *ChannelService {
	return &ChannelService{db: db, cipher: cipher}
}

// ChannelView 是下发前端的渠道结构：一个渠道共享 Base URL，下面挂多把密钥。
type ChannelView struct {
	ID          string           `json:"id"`
	Name        string           `json:"name"`
	BaseURL     string           `json:"baseUrl"`
	Enabled     bool             `json:"enabled"`
	SortOrder   int              `json:"sortOrder"`
	Credentials []CredentialView `json:"credentials"`
}

// CredentialView 是一把密钥（接入点），协议与模型都挂在它下面，绝不下发 apiKey。
type CredentialView struct {
	ID                          string      `json:"id"`
	ChannelID                   string      `json:"channelId"`
	Name                        string      `json:"name"`
	APIFormat                   string      `json:"apiFormat"`
	APIFormatMode               string      `json:"apiFormatMode"`
	ImageResponseFormat         string      `json:"imageResponseFormat"`
	ReferenceImageRequestFormat string      `json:"referenceImageRequestFormat"`
	Enabled                     bool        `json:"enabled"`
	SortOrder                   int         `json:"sortOrder"`
	HasAPIKey                   bool        `json:"hasApiKey"`
	Models                      []ModelView `json:"models"`
}

// ModelView 是渠道模型，只暴露名称、能力和中转分组；点数统一由用户模型配置。
type ModelView struct {
	ID           string   `json:"id"`
	CredentialID string   `json:"credentialId"`
	ModelName    string   `json:"modelName"`
	DisplayName  string   `json:"displayName"`
	Capabilities []string `json:"capabilities"`
	RelayGroup   string   `json:"relayGroup"`
	Enabled      bool     `json:"enabled"`
	SortOrder    int      `json:"sortOrder"`
}

// ListForUser 返回用户可见的模型清单：只含启用渠道、启用密钥下的启用模型。
func (s *ChannelService) ListForUser() ([]ChannelView, error) {
	var channels []model.Channel
	if err := s.db.Where("enabled = ?", true).Order("sort_order ASC, created_at ASC").Find(&channels).Error; err != nil {
		return nil, err
	}
	return s.attachCredentials(channels, true)
}

// ListForAdmin 返回全部渠道（含停用），供管理后台维护。
func (s *ChannelService) ListForAdmin() ([]ChannelView, error) {
	var channels []model.Channel
	if err := s.db.Order("sort_order ASC, created_at ASC").Find(&channels).Error; err != nil {
		return nil, err
	}
	return s.attachCredentials(channels, false)
}

func (s *ChannelService) attachCredentials(channels []model.Channel, onlyEnabled bool) ([]ChannelView, error) {
	if len(channels) == 0 {
		return []ChannelView{}, nil
	}
	channelIDs := make([]string, 0, len(channels))
	for _, ch := range channels {
		channelIDs = append(channelIDs, ch.ID)
	}

	credentialQuery := s.db.Where("channel_id IN ?", channelIDs)
	if onlyEnabled {
		credentialQuery = credentialQuery.Where("enabled = ?", true)
	}
	var credentials []model.ChannelCredential
	if err := credentialQuery.Order("sort_order ASC, created_at ASC").Find(&credentials).Error; err != nil {
		return nil, err
	}

	credentialIDs := make([]string, 0, len(credentials))
	for _, item := range credentials {
		credentialIDs = append(credentialIDs, item.ID)
	}
	modelQuery := s.db.Where("credential_id IN ?", credentialIDs)
	if onlyEnabled {
		modelQuery = modelQuery.Where("enabled = ?", true)
	}
	var models []model.ChannelModel
	if len(credentialIDs) > 0 {
		if err := modelQuery.Order("sort_order ASC, created_at ASC").Find(&models).Error; err != nil {
			return nil, err
		}
	}
	byCredential := map[string][]ModelView{}
	for _, item := range models {
		byCredential[item.CredentialID] = append(byCredential[item.CredentialID], ModelView{
			ID:           item.ID,
			CredentialID: item.CredentialID,
			ModelName:    item.ModelName,
			DisplayName:  item.DisplayName,
			Capabilities: item.Capabilities,
			RelayGroup:   item.RelayGroup,
			Enabled:      item.Enabled,
			SortOrder:    item.SortOrder,
		})
	}
	byChannel := map[string][]CredentialView{}
	for _, item := range credentials {
		items := byCredential[item.ID]
		if items == nil {
			items = []ModelView{}
		}
		byChannel[item.ChannelID] = append(byChannel[item.ChannelID], CredentialView{
			ID:                          item.ID,
			ChannelID:                   item.ChannelID,
			Name:                        item.Name,
			APIFormat:                   item.APIFormat,
			APIFormatMode:               item.APIFormatMode,
			ImageResponseFormat:         item.ImageResponseFormat,
			ReferenceImageRequestFormat: normalizeReferenceImageRequestFormat(item.ReferenceImageRequestFormat),
			Enabled:                     item.Enabled,
			SortOrder:                   item.SortOrder,
			HasAPIKey:                   item.APIKeyCipher != "",
			Models:                      items,
		})
	}

	views := make([]ChannelView, 0, len(channels))
	for _, ch := range channels {
		items := byChannel[ch.ID]
		if items == nil {
			items = []CredentialView{}
		}
		views = append(views, ChannelView{
			ID:          ch.ID,
			Name:        ch.Name,
			BaseURL:     ch.BaseURL,
			Enabled:     ch.Enabled,
			SortOrder:   ch.SortOrder,
			Credentials: items,
		})
	}
	return views, nil
}

// ChannelInput 是管理后台提交的渠道结构（只含地址与分组信息）。
type ChannelInput struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	BaseURL   string `json:"baseUrl"`
	Enabled   *bool  `json:"enabled"`
	SortOrder int    `json:"sortOrder"`
}

func (s *ChannelService) Save(input ChannelInput) (ChannelView, error) {
	name := strings.TrimSpace(input.Name)
	if name == "" {
		return ChannelView{}, errors.New("渠道名称不能为空")
	}
	baseURL := strings.TrimRight(strings.TrimSpace(input.BaseURL), "/")
	if baseURL == "" {
		return ChannelView{}, errors.New("Base URL 不能为空")
	}

	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = newID()
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}

	var existing model.Channel
	found := s.db.Where("id = ?", id).First(&existing).Error == nil
	updates := map[string]any{
		"name":       name,
		"base_url":   baseURL,
		"enabled":    enabled,
		"sort_order": input.SortOrder,
		"updated_at": time.Now(),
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
	return s.viewForChannel(id, false)
}

func (s *ChannelService) Delete(id string) error {
	return s.db.Transaction(func(tx *gorm.DB) error {
		var credentials []model.ChannelCredential
		if err := tx.Where("channel_id = ?", id).Find(&credentials).Error; err != nil {
			return err
		}
		if len(credentials) > 0 {
			ids := make([]string, 0, len(credentials))
			for _, item := range credentials {
				ids = append(ids, item.ID)
			}
			if err := tx.Where("credential_id IN ?", ids).Delete(&model.ChannelModel{}).Error; err != nil {
				return err
			}
		}
		if err := tx.Where("channel_id = ?", id).Delete(&model.ChannelCredential{}).Error; err != nil {
			return err
		}
		return tx.Where("id = ?", id).Delete(&model.Channel{}).Error
	})
}

// CredentialInput 是管理后台提交的密钥结构，APIKey 为空表示保持原值不变。
type CredentialInput struct {
	ID                          string `json:"id"`
	ChannelID                   string `json:"channelId"`
	Name                        string `json:"name"`
	APIKey                      string `json:"apiKey"`
	APIFormat                   string `json:"apiFormat"`
	APIFormatMode               string `json:"apiFormatMode"`
	ImageResponseFormat         string `json:"imageResponseFormat"`
	ReferenceImageRequestFormat string `json:"referenceImageRequestFormat"`
	Enabled                     *bool  `json:"enabled"`
	SortOrder                   int    `json:"sortOrder"`
}

func (s *ChannelService) SaveCredential(input CredentialInput) (CredentialView, error) {
	channelID := strings.TrimSpace(input.ChannelID)
	if channelID == "" {
		return CredentialView{}, errors.New("必须归属某个渠道")
	}
	var channel model.Channel
	if err := s.db.Where("id = ?", channelID).First(&channel).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return CredentialView{}, ErrChannelNotFound
		}
		return CredentialView{}, err
	}
	name := strings.TrimSpace(input.Name)
	if name == "" {
		name = "默认密钥"
	}

	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = newID()
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	apiFormat := defaultString(input.APIFormat, "openai")
	apiFormatMode := defaultString(input.APIFormatMode, "auto")
	// Midjourney II / 原生协议的模型名与旧 midjourney 协议重名，自动推断会选错协议，强制手动指定。
	if IsMidjourneyIIFormat(apiFormat) || IsMidjourneyNativeFormat(apiFormat) || IsGrokFormat(apiFormat) {
		apiFormatMode = "manual"
	}
	row := model.ChannelCredential{
		ID:                          id,
		ChannelID:                   channelID,
		Name:                        name,
		APIFormat:                   apiFormat,
		APIFormatMode:               apiFormatMode,
		ImageResponseFormat:         normalizeImageResponseFormat(input.ImageResponseFormat),
		ReferenceImageRequestFormat: normalizeReferenceImageRequestFormat(input.ReferenceImageRequestFormat),
		Enabled:                     enabled,
		SortOrder:                   input.SortOrder,
	}

	var existing model.ChannelCredential
	found := s.db.Where("id = ?", id).First(&existing).Error == nil
	if strings.TrimSpace(input.APIKey) != "" {
		cipherText, err := s.cipher.Encrypt(strings.TrimSpace(input.APIKey))
		if err != nil {
			return CredentialView{}, err
		}
		row.APIKeyCipher = cipherText
	} else if found {
		row.APIKeyCipher = existing.APIKeyCipher
	}

	updates := map[string]any{
		"channel_id":                     row.ChannelID,
		"name":                           row.Name,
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
		if err := s.db.Model(&model.ChannelCredential{}).Where("id = ?", id).Updates(updates).Error; err != nil {
			return CredentialView{}, err
		}
	} else {
		updates["id"] = id
		updates["created_at"] = time.Now()
		if err := s.db.Model(&model.ChannelCredential{}).Create(updates).Error; err != nil {
			return CredentialView{}, err
		}
	}

	modelViews, err := s.modelsForCredential(id, false)
	if err != nil {
		return CredentialView{}, err
	}
	return CredentialView{
		ID:                          id,
		ChannelID:                   row.ChannelID,
		Name:                        row.Name,
		APIFormat:                   row.APIFormat,
		APIFormatMode:               row.APIFormatMode,
		ImageResponseFormat:         row.ImageResponseFormat,
		ReferenceImageRequestFormat: row.ReferenceImageRequestFormat,
		Enabled:                     row.Enabled,
		SortOrder:                   row.SortOrder,
		HasAPIKey:                   row.APIKeyCipher != "",
		Models:                      modelViews,
	}, nil
}

func (s *ChannelService) DeleteCredential(id string) error {
	return s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("credential_id = ?", id).Delete(&model.ChannelModel{}).Error; err != nil {
			return err
		}
		return tx.Where("id = ?", id).Delete(&model.ChannelCredential{}).Error
	})
}

// ModelInput 是管理后台提交的模型结构。
type ModelInput struct {
	ID           string   `json:"id"`
	CredentialID string   `json:"credentialId"`
	ModelName    string   `json:"modelName"`
	DisplayName  string   `json:"displayName"`
	Capabilities []string `json:"capabilities"`
	RelayGroup   string   `json:"relayGroup"`
	Enabled      *bool    `json:"enabled"`
	SortOrder    int      `json:"sortOrder"`
}

func (s *ChannelService) SaveModel(input ModelInput) error {
	modelName := strings.TrimSpace(input.ModelName)
	if modelName == "" {
		return errors.New("模型名称不能为空")
	}
	credentialID := strings.TrimSpace(input.CredentialID)
	if credentialID == "" {
		return errors.New("必须归属某个密钥")
	}
	var credential model.ChannelCredential
	if err := s.db.Where("id = ?", credentialID).First(&credential).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrCredentialNotFound
		}
		return err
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
		ID:           id,
		CredentialID: credentialID,
		ModelName:    modelName,
		DisplayName:  defaultString(strings.TrimSpace(input.DisplayName), modelName),
		Capabilities: capabilities,
		RelayGroup:   strings.TrimSpace(input.RelayGroup),
		Enabled:      enabled,
		SortOrder:    input.SortOrder,
	}
	capabilitiesJSON, err := json.Marshal(row.Capabilities)
	if err != nil {
		return err
	}
	// 同 SaveCredential：显式写 SQL，避免默认值覆盖 enabled/credit_cost 零值。
	updates := map[string]any{
		"credential_id": row.CredentialID,
		"model_name":    row.ModelName,
		"display_name":  row.DisplayName,
		"capabilities":  string(capabilitiesJSON),
		"relay_group":   row.RelayGroup,
		"enabled":       row.Enabled,
		"sort_order":    row.SortOrder,
		"updated_at":    time.Now(),
	}
	var existing model.ChannelModel
	if s.db.Where("id = ?", id).First(&existing).Error == nil {
		if err := s.db.Model(&model.ChannelModel{}).Where("id = ?", id).Updates(updates).Error; err != nil {
			return err
		}
		return SyncUserModelCapabilitiesForChannelModel(s.db, id)
	}
	/*
	 * 新增走显式 INSERT：Create(map) 在 Postgres 下会带 RETURNING 把整行扫回来，
	 * jsonb 的 capabilities 会被当成 []byte 直接塞进 []string，绕过 serializer:json；
	 * 而有 default 标签的列在 Create(&struct) 时零值会被数据库默认值覆盖。
	 */
	now := time.Now()
	if err := s.db.Exec(
		`INSERT INTO channel_models
			(id, credential_id, model_name, display_name, capabilities, relay_group, enabled, sort_order, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?)`,
		row.ID, row.CredentialID, row.ModelName, row.DisplayName, string(capabilitiesJSON), row.RelayGroup, row.Enabled, row.SortOrder, now, now,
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
	return s.renumberModels(row.CredentialID)
}

// renumberModels 按当前排序重写 sort_order，让序号始终连续。
func (s *ChannelService) renumberModels(credentialID string) error {
	var models []model.ChannelModel
	if err := s.db.Where("credential_id = ?", credentialID).Order("sort_order ASC, created_at ASC").Find(&models).Error; err != nil {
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

// ResolveKey 取出某把密钥的渠道与明文，仅供服务端代理调用上游使用。
func (s *ChannelService) ResolveKey(credentialID string) (model.Channel, model.ChannelCredential, string, error) {
	var credential model.ChannelCredential
	if err := s.db.Where("id = ?", credentialID).First(&credential).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return model.Channel{}, credential, "", ErrCredentialNotFound
		}
		return model.Channel{}, credential, "", err
	}
	if !credential.Enabled {
		return model.Channel{}, credential, "", ErrCredentialNotFound
	}
	var channel model.Channel
	if err := s.db.Where("id = ?", credential.ChannelID).First(&channel).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return channel, credential, "", ErrChannelNotFound
		}
		return channel, credential, "", err
	}
	if !channel.Enabled {
		return channel, credential, "", ErrChannelNotFound
	}
	plain, err := s.cipher.Decrypt(credential.APIKeyCipher)
	if err != nil {
		return channel, credential, "", err
	}
	return channel, credential, plain, nil
}

func (s *ChannelService) viewForChannel(id string, onlyEnabled bool) (ChannelView, error) {
	var ch model.Channel
	if err := s.db.Where("id = ?", id).First(&ch).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ChannelView{}, ErrChannelNotFound
		}
		return ChannelView{}, err
	}
	views, err := s.attachCredentials([]model.Channel{ch}, onlyEnabled)
	if err != nil {
		return ChannelView{}, err
	}
	if len(views) == 0 {
		return ChannelView{}, ErrChannelNotFound
	}
	return views[0], nil
}

func (s *ChannelService) modelsForCredential(credentialID string, onlyEnabled bool) ([]ModelView, error) {
	query := s.db.Where("credential_id = ?", credentialID)
	if onlyEnabled {
		query = query.Where("enabled = ?", true)
	}
	var models []model.ChannelModel
	if err := query.Order("sort_order ASC, created_at ASC").Find(&models).Error; err != nil {
		return nil, err
	}
	out := make([]ModelView, 0, len(models))
	for _, item := range models {
		out = append(out, ModelView{
			ID:           item.ID,
			CredentialID: item.CredentialID,
			ModelName:    item.ModelName,
			DisplayName:  item.DisplayName,
			Capabilities: item.Capabilities,
			RelayGroup:   item.RelayGroup,
			Enabled:      item.Enabled,
			SortOrder:    item.SortOrder,
		})
	}
	return out, nil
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
// normalizeImageResponseFormat 归一化图片返回格式：空表示「不指定」，请求里不传 response_format；
// 仅显式配置 url / b64_json 时才向上游发送该参数。未知值按不指定处理。
func normalizeImageResponseFormat(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "url":
		return "url"
	case "b64_json":
		return "b64_json"
	default:
		return ""
	}
}

func normalizeReferenceImageRequestFormat(value string) string {
	if strings.TrimSpace(value) == "form-data" {
		return "form-data"
	}
	return "url"
}

// normalizeMidjourneyMode 只接受 relax / fast；其它值一律按默认 relax。
func normalizeMidjourneyMode(value string) string {
	if strings.EqualFold(strings.TrimSpace(value), "fast") {
		return "fast"
	}
	return "relax"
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

// MigrateLegacy 把旧库 config_json 里的渠道搬到 channels/channel_credentials/channel_models 并加密密钥。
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
		channelRow := model.Channel{
			ID:        legacy.ID,
			Name:      defaultString(legacy.Name, legacy.ID),
			BaseURL:   strings.TrimRight(strings.TrimSpace(legacy.BaseURL), "/"),
			Enabled:   true,
			SortOrder: index,
		}
		if err := s.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&channelRow).Error; err != nil {
			return migrated, err
		}

		credentialRow := model.ChannelCredential{
			ID:                          newID(),
			ChannelID:                   legacy.ID,
			Name:                        "默认密钥",
			APIKeyCipher:                cipherText,
			APIFormat:                   defaultString(legacy.APIFormat, "openai"),
			APIFormatMode:               defaultString(legacy.APIFormatMode, "auto"),
			ImageResponseFormat:         normalizeImageResponseFormat(legacy.ImageResponseFormat),
			ReferenceImageRequestFormat: normalizeReferenceImageRequestFormat(legacy.ReferenceImageRequestFormat),
			Enabled:                     true,
			SortOrder:                   0,
		}
		if err := s.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&credentialRow).Error; err != nil {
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
				CredentialID: credentialRow.ID,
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
