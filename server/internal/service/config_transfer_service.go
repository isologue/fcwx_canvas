package service

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

// ConfigTransferService 负责管理后台「渠道配置 / 用户模型」的导入导出，方便本地配好后搬到线上。
//
// 导出会带上渠道 API Key 明文（用于迁移），所以只允许管理员下载；
// 导入按名称做 upsert，不删除导出文件里没有的线上数据。
type ConfigTransferService struct {
	db         *gorm.DB
	cipher     *crypto.Cipher
	userModels *UserModelService
}

func NewConfigTransferService(db *gorm.DB, cipher *crypto.Cipher, userModels *UserModelService) *ConfigTransferService {
	return &ConfigTransferService{db: db, cipher: cipher, userModels: userModels}
}

// ===== 渠道配置 =====

type ChannelsExport struct {
	Version    int             `json:"version"`
	ExportedAt string          `json:"exportedAt"`
	Channels   []ExportChannel `json:"channels"`
}

type ExportChannel struct {
	Name        string             `json:"name"`
	BaseURL     string             `json:"baseUrl"`
	Enabled     bool               `json:"enabled"`
	SortOrder   int                `json:"sortOrder"`
	Credentials []ExportCredential `json:"credentials"`
}

type ExportCredential struct {
	Name                        string               `json:"name"`
	APIKey                      string               `json:"apiKey"`
	APIFormat                   string               `json:"apiFormat"`
	APIFormatMode               string               `json:"apiFormatMode"`
	ImageResponseFormat         string               `json:"imageResponseFormat"`
	ReferenceImageRequestFormat string               `json:"referenceImageRequestFormat"`
	Enabled                     bool                 `json:"enabled"`
	SortOrder                   int                  `json:"sortOrder"`
	Models                      []ExportChannelModel `json:"models"`
}

type ExportChannelModel struct {
	ModelName    string   `json:"modelName"`
	DisplayName  string   `json:"displayName"`
	Capabilities []string `json:"capabilities"`
	RelayGroup   string   `json:"relayGroup"`
	Enabled      bool     `json:"enabled"`
	SortOrder    int      `json:"sortOrder"`
}

type ChannelsImportResult struct {
	Channels    int `json:"channels"`
	Credentials int `json:"credentials"`
	Models      int `json:"models"`
}

// Import structs 用指针接收 enabled，避免手改文件漏字段时把配置误停用。
type ChannelsImport struct {
	Version  int                  `json:"version"`
	Channels []ChannelsImportItem `json:"channels"`
}

type ChannelsImportItem struct {
	Name        string                 `json:"name"`
	BaseURL     string                 `json:"baseUrl"`
	Enabled     *bool                  `json:"enabled"`
	SortOrder   int                    `json:"sortOrder"`
	Credentials []CredentialImportItem `json:"credentials"`
}

type CredentialImportItem struct {
	Name                        string                   `json:"name"`
	APIKey                      string                   `json:"apiKey"`
	APIFormat                   string                   `json:"apiFormat"`
	APIFormatMode               string                   `json:"apiFormatMode"`
	ImageResponseFormat         string                   `json:"imageResponseFormat"`
	ReferenceImageRequestFormat string                   `json:"referenceImageRequestFormat"`
	Enabled                     *bool                    `json:"enabled"`
	SortOrder                   int                      `json:"sortOrder"`
	Models                      []ChannelModelImportItem `json:"models"`
}

type ChannelModelImportItem struct {
	ModelName    string   `json:"modelName"`
	DisplayName  string   `json:"displayName"`
	Capabilities []string `json:"capabilities"`
	RelayGroup   string   `json:"relayGroup"`
	Enabled      *bool    `json:"enabled"`
	SortOrder    int      `json:"sortOrder"`
}

func (s *ConfigTransferService) ExportChannels() (ChannelsExport, error) {
	var channels []model.Channel
	if err := s.db.Order("sort_order ASC, created_at ASC").Find(&channels).Error; err != nil {
		return ChannelsExport{}, err
	}
	if len(channels) == 0 {
		return ChannelsExport{Version: 1, ExportedAt: time.Now().Format(time.RFC3339), Channels: []ExportChannel{}}, nil
	}
	ids := make([]string, 0, len(channels))
	for _, row := range channels {
		ids = append(ids, row.ID)
	}
	var credentials []model.ChannelCredential
	if err := s.db.Where("channel_id IN ?", ids).Order("sort_order ASC, created_at ASC").Find(&credentials).Error; err != nil {
		return ChannelsExport{}, err
	}
	var channelModels []model.ChannelModel
	if len(credentials) > 0 {
		credIDs := make([]string, 0, len(credentials))
		for _, row := range credentials {
			credIDs = append(credIDs, row.ID)
		}
		if err := s.db.Where("credential_id IN ?", credIDs).Order("sort_order ASC, created_at ASC").Find(&channelModels).Error; err != nil {
			return ChannelsExport{}, err
		}
	}
	modelsByCredential := map[string][]ExportChannelModel{}
	for _, row := range channelModels {
		modelsByCredential[row.CredentialID] = append(modelsByCredential[row.CredentialID], ExportChannelModel{
			ModelName:    row.ModelName,
			DisplayName:  row.DisplayName,
			Capabilities: row.Capabilities,
			RelayGroup:   row.RelayGroup,
			Enabled:      row.Enabled,
			SortOrder:    row.SortOrder,
		})
	}
	credentialsByChannel := map[string][]ExportCredential{}
	for _, row := range credentials {
		apiKey := ""
		if row.APIKeyCipher != "" {
			plain, err := s.cipher.Decrypt(row.APIKeyCipher)
			if err != nil {
				return ChannelsExport{}, fmt.Errorf("渠道密钥「%s」无法解密，请确认当前 ENCRYPTION_KEY 与保存时一致", row.Name)
			}
			apiKey = plain
		}
		credentialsByChannel[row.ChannelID] = append(credentialsByChannel[row.ChannelID], ExportCredential{
			Name:                        row.Name,
			APIKey:                      apiKey,
			APIFormat:                   row.APIFormat,
			APIFormatMode:               row.APIFormatMode,
			ImageResponseFormat:         row.ImageResponseFormat,
			ReferenceImageRequestFormat: normalizeReferenceImageRequestFormat(row.ReferenceImageRequestFormat),
			Enabled:                     row.Enabled,
			SortOrder:                   row.SortOrder,
			Models:                      modelsByCredential[row.ID],
		})
	}

	exported := make([]ExportChannel, 0, len(channels))
	for _, row := range channels {
		items := credentialsByChannel[row.ID]
		if items == nil {
			items = []ExportCredential{}
		}
		exported = append(exported, ExportChannel{
			Name:        row.Name,
			BaseURL:     row.BaseURL,
			Enabled:     row.Enabled,
			SortOrder:   row.SortOrder,
			Credentials: items,
		})
	}
	return ChannelsExport{Version: 1, ExportedAt: time.Now().Format(time.RFC3339), Channels: exported}, nil
}

func (s *ConfigTransferService) ImportChannels(input ChannelsImport) (ChannelsImportResult, error) {
	if input.Version != 0 && input.Version != 1 {
		return ChannelsImportResult{}, errors.New("不支持的渠道配置版本")
	}
	if len(input.Channels) == 0 {
		return ChannelsImportResult{}, errors.New("文件里没有渠道配置")
	}
	result := ChannelsImportResult{}
	err := s.db.Transaction(func(tx *gorm.DB) error {
		for channelIndex, item := range input.Channels {
			name := strings.TrimSpace(item.Name)
			baseURL := strings.TrimRight(strings.TrimSpace(item.BaseURL), "/")
			if name == "" || baseURL == "" {
				return fmt.Errorf("第 %d 个渠道缺少名称或 Base URL", channelIndex+1)
			}
			enabled := true
			if item.Enabled != nil {
				enabled = *item.Enabled
			}
			var channel model.Channel
			found := tx.Where("name = ?", name).First(&channel).Error == nil
			if found {
				if err := tx.Model(&model.Channel{}).Where("id = ?", channel.ID).Updates(map[string]any{
					"base_url": baseURL, "enabled": enabled, "sort_order": item.SortOrder, "updated_at": time.Now(),
				}).Error; err != nil {
					return err
				}
			} else {
				channel = model.Channel{ID: newID(), Name: name, BaseURL: baseURL, Enabled: enabled, SortOrder: item.SortOrder}
				if err := tx.Create(&channel).Error; err != nil {
					return err
				}
			}
			result.Channels++
			for credIndex, credItem := range item.Credentials {
				credName := strings.TrimSpace(credItem.Name)
				if credName == "" {
					credName = "默认密钥"
				}
				credEnabled := true
				if credItem.Enabled != nil {
					credEnabled = *credItem.Enabled
				}
				var credential model.ChannelCredential
				credFound := tx.Where("channel_id = ? AND name = ?", channel.ID, credName).First(&credential).Error == nil
				apiFormat := defaultString(credItem.APIFormat, "openai")
				apiFormatMode := defaultString(credItem.APIFormatMode, "auto")
				imageFormat := normalizeImageResponseFormat(credItem.ImageResponseFormat)
				referenceFormat := normalizeReferenceImageRequestFormat(credItem.ReferenceImageRequestFormat)
				updates := map[string]any{
					"api_format": apiFormat, "api_format_mode": apiFormatMode,
					"image_response_format": imageFormat, "reference_image_request_format": referenceFormat,
					"enabled": credEnabled, "sort_order": credItem.SortOrder, "updated_at": time.Now(),
				}
				if strings.TrimSpace(credItem.APIKey) != "" {
					cipherText, err := s.cipher.Encrypt(strings.TrimSpace(credItem.APIKey))
					if err != nil {
						return err
					}
					updates["api_key_cipher"] = cipherText
				}
				if credFound {
					if err := tx.Model(&model.ChannelCredential{}).Where("id = ?", credential.ID).Updates(updates).Error; err != nil {
						return err
					}
				} else {
					credential = model.ChannelCredential{ID: newID(), ChannelID: channel.ID, Name: credName, Enabled: credEnabled}
					credential.APIFormat = apiFormat
					credential.APIFormatMode = apiFormatMode
					credential.ImageResponseFormat = imageFormat
					credential.ReferenceImageRequestFormat = referenceFormat
					credential.SortOrder = credItem.SortOrder
					if value, ok := updates["api_key_cipher"]; ok {
						credential.APIKeyCipher = value.(string)
					}
					if err := tx.Create(&credential).Error; err != nil {
						return err
					}
				}
				result.Credentials++
				for _, modelItem := range credItem.Models {
					modelName := strings.TrimSpace(modelItem.ModelName)
					if modelName == "" {
						return fmt.Errorf("渠道「%s」第 %d 把密钥有模型缺少名称", name, credIndex+1)
					}
					capabilities, ok := normalizeCapabilities(modelItem.Capabilities)
					if !ok {
						return fmt.Errorf("模型「%s」的能力类型不合法", modelName)
					}
					capsJSON, err := json.Marshal(capabilities)
					if err != nil {
						return err
					}
					modelEnabled := true
					if modelItem.Enabled != nil {
						modelEnabled = *modelItem.Enabled
					}
					displayName := defaultString(strings.TrimSpace(modelItem.DisplayName), modelName)
					var existing model.ChannelModel
					modelFound := tx.Where("credential_id = ? AND model_name = ?", credential.ID, modelName).First(&existing).Error == nil
					modelUpdates := map[string]any{
						"display_name": displayName, "capabilities": string(capsJSON),
						"relay_group": strings.TrimSpace(modelItem.RelayGroup), "enabled": modelEnabled,
						"sort_order": modelItem.SortOrder, "updated_at": time.Now(),
					}
					if modelFound {
						if err := tx.Model(&model.ChannelModel{}).Where("id = ?", existing.ID).Updates(modelUpdates).Error; err != nil {
							return err
						}
					} else {
						now := time.Now()
						if err := tx.Exec(`INSERT INTO channel_models
							(id, credential_id, model_name, display_name, capabilities, relay_group, enabled, sort_order, created_at, updated_at)
							VALUES (?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?)`,
							newID(), credential.ID, modelName, displayName, string(capsJSON),
							strings.TrimSpace(modelItem.RelayGroup), modelEnabled, modelItem.SortOrder, now, now).Error; err != nil {
							return err
						}
					}
					result.Models++
				}
			}
		}
		return nil
	})
	return result, err
}

// ===== 用户模型 =====

type UserModelsExport struct {
	Version    int                    `json:"version"`
	ExportedAt string                 `json:"exportedAt"`
	Groups     []ExportUserModelGroup `json:"groups"`
}

type ExportUserModelGroup struct {
	Name      string            `json:"name"`
	SortOrder int               `json:"sortOrder"`
	Enabled   bool              `json:"enabled"`
	Models    []ExportUserModel `json:"models"`
}

type ExportUserModel struct {
	Name             string             `json:"name"`
	CreditCost       float64            `json:"creditCost"`
	BillingMode      string             `json:"billingMode"`
	PriceTiers       map[string]float64 `json:"priceTiers"`
	DefaultQuality   string             `json:"defaultQuality"`
	MJFastMultiplier float64            `json:"mjFastMultiplier"`
	SortOrder        int                `json:"sortOrder"`
	Enabled          bool               `json:"enabled"`
	Candidates       []ExportCandidate  `json:"candidates"`
}

type ExportCandidate struct {
	ChannelName    string `json:"channelName"`
	ChannelBaseURL string `json:"channelBaseUrl"`
	CredentialName string `json:"credentialName"`
	ModelName      string `json:"modelName"`
}

type UserModelsImportResult struct {
	Groups     int `json:"groups"`
	Models     int `json:"models"`
	Candidates int `json:"candidates"`
}

type UserModelsImport struct {
	Version int                    `json:"version"`
	Groups  []UserModelGroupImport `json:"groups"`
}

type UserModelGroupImport struct {
	Name      string            `json:"name"`
	SortOrder int               `json:"sortOrder"`
	Enabled   *bool             `json:"enabled"`
	Models    []UserModelImport `json:"models"`
}

type UserModelImport struct {
	Name             string                `json:"name"`
	CreditCost       float64               `json:"creditCost"`
	BillingMode      string                `json:"billingMode"`
	PriceTiers       map[string]float64    `json:"priceTiers"`
	DefaultQuality   string                `json:"defaultQuality"`
	MJFastMultiplier *float64              `json:"mjFastMultiplier"`
	SortOrder        int                   `json:"sortOrder"`
	Enabled          *bool                 `json:"enabled"`
	Candidates       []UserCandidateImport `json:"candidates"`
}

type UserCandidateImport struct {
	ChannelName    string `json:"channelName"`
	ChannelBaseURL string `json:"channelBaseUrl"`
	CredentialName string `json:"credentialName"`
	ModelName      string `json:"modelName"`
}

func (s *ConfigTransferService) ExportUserModels() (UserModelsExport, error) {
	var groups []model.UserModelGroup
	if err := s.db.Order("sort_order ASC, created_at ASC").Find(&groups).Error; err != nil {
		return UserModelsExport{}, err
	}
	var models []model.UserModel
	if err := s.db.Order("sort_order ASC, created_at ASC").Find(&models).Error; err != nil {
		return UserModelsExport{}, err
	}
	type candidateRow struct {
		UserModelID    string
		ChannelName    string
		ChannelBaseURL string
		CredentialName string
		ModelName      string
		SortOrder      int
	}
	var candidateRows []candidateRow
	if err := s.db.Table("user_model_candidates AS umc").
		Select("umc.user_model_id, c.name AS channel_name, c.base_url AS channel_base_url, cr.name AS credential_name, cm.model_name, umc.sort_order").
		Joins("JOIN channel_models cm ON cm.id = umc.channel_model_id").
		Joins("JOIN channel_credentials cr ON cr.id = cm.credential_id").
		Joins("JOIN channels c ON c.id = cr.channel_id").
		Order("umc.sort_order ASC").Scan(&candidateRows).Error; err != nil {
		return UserModelsExport{}, err
	}
	candidatesByModel := map[string][]ExportCandidate{}
	for _, row := range candidateRows {
		candidatesByModel[row.UserModelID] = append(candidatesByModel[row.UserModelID], ExportCandidate{
			ChannelName: row.ChannelName, ChannelBaseURL: row.ChannelBaseURL,
			CredentialName: row.CredentialName, ModelName: row.ModelName,
		})
	}
	modelsByGroup := map[string][]ExportUserModel{}
	for _, row := range models {
		modelsByGroup[row.GroupID] = append(modelsByGroup[row.GroupID], ExportUserModel{
			Name: row.Name, CreditCost: CentsToCredits(row.CreditCost), BillingMode: row.BillingMode,
			PriceTiers: PriceTiersToCredits(row.PriceTiers), DefaultQuality: row.DefaultQuality,
			MJFastMultiplier: MJFastMultiplierValue(row.MJFastMultiplierBps),
			SortOrder:        row.SortOrder, Enabled: row.Enabled, Candidates: candidatesByModel[row.ID],
		})
	}
	exported := make([]ExportUserModelGroup, 0, len(groups))
	for _, group := range groups {
		items := modelsByGroup[group.ID]
		if items == nil {
			items = []ExportUserModel{}
		}
		exported = append(exported, ExportUserModelGroup{
			Name: group.Name, SortOrder: group.SortOrder, Enabled: group.Enabled, Models: items,
		})
	}
	return UserModelsExport{Version: 1, ExportedAt: time.Now().Format(time.RFC3339), Groups: exported}, nil
}

func (s *ConfigTransferService) ImportUserModels(input UserModelsImport) (UserModelsImportResult, error) {
	if input.Version != 0 && input.Version != 1 {
		return UserModelsImportResult{}, errors.New("不支持的用户模型配置版本")
	}
	if len(input.Groups) == 0 {
		return UserModelsImportResult{}, errors.New("文件里没有用户模型分组")
	}
	result := UserModelsImportResult{}
	err := s.db.Transaction(func(tx *gorm.DB) error {
		for groupIndex, groupItem := range input.Groups {
			name := strings.TrimSpace(groupItem.Name)
			if name == "" {
				return fmt.Errorf("第 %d 个分组缺少名称", groupIndex+1)
			}
			enabled := true
			if groupItem.Enabled != nil {
				enabled = *groupItem.Enabled
			}
			var group model.UserModelGroup
			found := tx.Where("name = ?", name).First(&group).Error == nil
			if found {
				if err := tx.Model(&model.UserModelGroup{}).Where("id = ?", group.ID).Updates(map[string]any{
					"sort_order": groupItem.SortOrder, "enabled": enabled, "updated_at": time.Now(),
				}).Error; err != nil {
					return err
				}
			} else {
				group = model.UserModelGroup{ID: newID(), Name: name, SortOrder: groupItem.SortOrder, Enabled: enabled}
				if err := tx.Create(&group).Error; err != nil {
					return err
				}
			}
			result.Groups++
			for modelIndex, modelItem := range groupItem.Models {
				modelName := strings.TrimSpace(modelItem.Name)
				if modelName == "" {
					return fmt.Errorf("分组「%s」第 %d 个模型缺少名称", name, modelIndex+1)
				}
				modelEnabled := true
				if modelItem.Enabled != nil {
					modelEnabled = *modelItem.Enabled
				}
				billingMode := strings.TrimSpace(modelItem.BillingMode)
				if billingMode != "per_second" {
					billingMode = "per_call"
				}
				creditCost, err := CreditsToCents(modelItem.CreditCost)
				if err != nil {
					return err
				}
				priceTiers, err := PriceTiersToCents(modelItem.PriceTiers)
				if err != nil {
					return err
				}
				defaultQuality, err := NormalizeDefaultQuality(modelItem.DefaultQuality)
				if err != nil {
					return err
				}
				if defaultQuality != "" {
					if _, ok := priceTiers[defaultQuality]; !ok {
						return fmt.Errorf("模型「%s」的默认清晰度必须配置对应价格", modelName)
					}
				}
				mjFastMultiplierBps, err := NormalizeMJFastMultiplierBps(modelItem.MJFastMultiplier)
				if err != nil {
					return fmt.Errorf("模型「%s」：%w", modelName, err)
				}
				priceTiersJSON, err := json.Marshal(priceTiers)
				if err != nil {
					return err
				}
				var existing model.UserModel
				modelFound := tx.Where("group_id = ? AND name = ?", group.ID, modelName).First(&existing).Error == nil
				if modelFound {
					if err := tx.Model(&model.UserModel{}).Where("id = ?", existing.ID).Updates(map[string]any{
						"credit_cost": creditCost, "billing_mode": billingMode,
						"price_tiers": string(priceTiersJSON), "default_quality": defaultQuality,
						"mj_fast_multiplier_bps": mjFastMultiplierBps,
						"sort_order":             modelItem.SortOrder, "enabled": modelEnabled, "updated_at": time.Now(),
					}).Error; err != nil {
						return err
					}
				} else {
					now := time.Now()
					if err := tx.Exec(`INSERT INTO user_models
						(id, group_id, name, capabilities, credit_cost, billing_mode, price_tiers, default_quality, mj_fast_multiplier_bps, sort_order, enabled, created_at, updated_at)
						VALUES (?, ?, ?, '[]'::jsonb, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?)`,
						newID(), group.ID, modelName, creditCost, billingMode, string(priceTiersJSON), defaultQuality, mjFastMultiplierBps, modelItem.SortOrder, modelEnabled, now, now).Error; err != nil {
						return err
					}
					if err := tx.Where("group_id = ? AND name = ?", group.ID, modelName).First(&existing).Error; err != nil {
						return err
					}
				}
				var ids []string
				for candidateIndex, candidateItem := range modelItem.Candidates {
					var channelID string
					query := tx.Table("channel_models AS cm").
						Select("cm.id").
						Joins("JOIN channel_credentials cr ON cr.id = cm.credential_id").
						Joins("JOIN channels c ON c.id = cr.channel_id").
						Where("c.name = ? AND cr.name = ? AND cm.model_name = ?", strings.TrimSpace(candidateItem.ChannelName), strings.TrimSpace(candidateItem.CredentialName), strings.TrimSpace(candidateItem.ModelName))
					baseURL := strings.TrimRight(strings.TrimSpace(candidateItem.ChannelBaseURL), "/")
					if baseURL != "" {
						query = query.Where("c.base_url = ?", baseURL)
					}
					if err := query.Limit(1).Scan(&channelID).Error; err != nil || channelID == "" {
						return fmt.Errorf("模型「%s」第 %d 个候选找不到：%s / %s / %s（请先导入渠道配置）",
							modelName, candidateIndex+1, candidateItem.ChannelName, candidateItem.CredentialName, candidateItem.ModelName)
					}
					ids = append(ids, channelID)
				}
				if len(ids) > 0 {
					if err := s.userModels.ensureSameAPIFormat(ids); err != nil {
						return fmt.Errorf("模型「%s」：%w", modelName, err)
					}
				}
				if err := tx.Where("user_model_id = ?", existing.ID).Delete(&model.UserModelCandidate{}).Error; err != nil {
					return err
				}
				for index, channelModelID := range ids {
					if err := tx.Create(&model.UserModelCandidate{
						ID: newID(), UserModelID: existing.ID, ChannelModelID: channelModelID, SortOrder: index, CreatedAt: time.Now(),
					}).Error; err != nil {
						return err
					}
					result.Candidates++
				}
				if err := s.userModels.syncCapabilities(tx, existing.ID); err != nil {
					return err
				}
				result.Models++
			}
		}
		return nil
	})
	return result, err
}
