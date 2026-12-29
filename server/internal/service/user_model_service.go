package service

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/isologue/fcwx/server/internal/model"
)

// ErrUserModelNotFound 表示用户模型不存在或已被删除。
var ErrUserModelNotFound = errors.New("用户模型不存在")

// ErrUserModelGroupNotFound 表示模型或批量添加指向的分组不存在（常见于新建分组尚未保存）。
var ErrUserModelGroupNotFound = errors.New("所属分组不存在，请先保存分组")

type UserModelCandidateView struct {
	ID             string `json:"id"`
	ChannelModelID string `json:"channelModelId"`
	ChannelID      string `json:"channelId"`
	ChannelName    string `json:"channelName"`
	ModelName      string `json:"modelName"`
	Enabled        bool   `json:"enabled"`
	SortOrder      int    `json:"sortOrder"`
}

type AdminUserModelView struct {
	ID               string                   `json:"id"`
	GroupID          string                   `json:"groupId"`
	Name             string                   `json:"name"`
	Capabilities     []string                 `json:"capabilities"`
	CreditCost       float64                  `json:"creditCost"`
	BillingMode      string                   `json:"billingMode"`
	PriceTiers       map[string]float64       `json:"priceTiers"`
	DefaultQuality   string                   `json:"defaultQuality"`
	MJFastMultiplier float64                  `json:"mjFastMultiplier"`
	SortOrder        int                      `json:"sortOrder"`
	Enabled          bool                     `json:"enabled"`
	Candidates       []UserModelCandidateView `json:"candidates"`
}

type AdminUserModelGroupView struct {
	ID        string               `json:"id"`
	Name      string               `json:"name"`
	SortOrder int                  `json:"sortOrder"`
	Enabled   bool                 `json:"enabled"`
	Models    []AdminUserModelView `json:"models"`
}

type PublicUserModelView struct {
	PricingVersion   string             `json:"pricingVersion"`
	ID               string             `json:"id"`
	Name             string             `json:"name"`
	Capabilities     []string           `json:"capabilities"`
	CreditCost       float64            `json:"creditCost"`
	BillingMode      string             `json:"billingMode"`
	PriceTiers       map[string]float64 `json:"priceTiers"`
	DefaultQuality   string             `json:"defaultQuality"`
	MJFastMultiplier float64            `json:"mjFastMultiplier"`
	GroupID          string             `json:"groupId"`
	GroupName        string             `json:"groupName"`
}

type PublicUserModelGroupView struct {
	ID     string                `json:"id"`
	Name   string                `json:"name"`
	Models []PublicUserModelView `json:"models"`
}

// ResolvedCandidate 是实际要请求的渠道模型，ModelID 即前端用的 "<channelId>::<modelName>"。
type ResolvedCandidate struct {
	Capabilities []string              `json:"capabilities"`
	Pricing      *UserModelPricingView `json:"pricing"`
	ChannelID    string                `json:"channelId"`
	ModelID      string                `json:"modelId"`
	ModelName    string                `json:"modelName"`
	// APIFormat 决定前端显示哪套参数（openai / minimax / gemini / sd）。
	APIFormat string `json:"apiFormat"`
}

type UserModelGroupInput struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	SortOrder int    `json:"sortOrder"`
	Enabled   *bool  `json:"enabled"`
}

type UserModelInput struct {
	ID               string             `json:"id"`
	GroupID          string             `json:"groupId"`
	Name             string             `json:"name"`
	Capabilities     []string           `json:"capabilities"`
	CreditCost       float64            `json:"creditCost"`
	BillingMode      string             `json:"billingMode"`
	PriceTiers       map[string]float64 `json:"priceTiers"`
	DefaultQuality   string             `json:"defaultQuality"`
	MJFastMultiplier *float64           `json:"mjFastMultiplier"`
	SortOrder        int                `json:"sortOrder"`
	Enabled          *bool              `json:"enabled"`
}

type UserModelService struct {
	db *gorm.DB
}

func NewUserModelService(db *gorm.DB) *UserModelService {
	return &UserModelService{db: db}
}

// ListAdmin 返回分组 + 模型 + 候选渠道模型的完整结构，供管理页使用。
func (s *UserModelService) ListAdmin() ([]AdminUserModelGroupView, error) {
	var groups []model.UserModelGroup
	if err := s.db.Order("sort_order ASC, created_at ASC").Find(&groups).Error; err != nil {
		return nil, err
	}
	var models []model.UserModel
	if err := s.db.Order("sort_order ASC, created_at ASC").Find(&models).Error; err != nil {
		return nil, err
	}

	var candidates []model.UserModelCandidate
	if err := s.db.Order("sort_order ASC, created_at ASC").Find(&candidates).Error; err != nil {
		return nil, err
	}

	// 候选要连带渠道信息一起给管理页展示。
	type candidateRow struct {
		ID                string
		UserModelID       string
		ChannelModelID    string
		SortOrder         int
		ChannelID         string
		ChannelName       string
		CredentialName    string
		ModelName         string
		ChannelEnabled    bool
		CredentialEnabled bool
		ModelEnabled      bool
	}
	var rows []candidateRow
	if len(candidates) > 0 {
		if err := s.db.Raw(`
			SELECT c.id, c.user_model_id, c.channel_model_id, c.sort_order,
			       cr.id AS channel_id, ch.name AS channel_name, cr.name AS credential_name, cm.model_name,
			       ch.enabled AS channel_enabled, cr.enabled AS credential_enabled, cm.enabled AS model_enabled
			FROM user_model_candidates c
			JOIN channel_models cm ON cm.id = c.channel_model_id
			JOIN channel_credentials cr ON cr.id = cm.credential_id
			JOIN channels ch ON ch.id = cr.channel_id
			ORDER BY c.sort_order ASC, c.created_at ASC`).Scan(&rows).Error; err != nil {
			return nil, err
		}
	}
	byModel := map[string][]UserModelCandidateView{}
	for _, row := range rows {
		byModel[row.UserModelID] = append(byModel[row.UserModelID], UserModelCandidateView{
			ID:             row.ID,
			ChannelModelID: row.ChannelModelID,
			ChannelID:      row.ChannelID,
			ChannelName:    row.ChannelName + " / " + row.CredentialName,
			ModelName:      row.ModelName,
			Enabled:        row.ChannelEnabled && row.CredentialEnabled && row.ModelEnabled,
			SortOrder:      row.SortOrder,
		})
	}

	// 能力不单独维护，统一按候选渠道模型取并集。
	capabilities, err := s.capabilitiesByUserModel()
	if err != nil {
		return nil, err
	}
	byGroup := map[string][]AdminUserModelView{}
	for _, item := range models {
		candidates := byModel[item.ID]
		if candidates == nil {
			candidates = []UserModelCandidateView{}
		}
		modelCapabilities := capabilities[item.ID]
		if modelCapabilities == nil {
			modelCapabilities = []string{}
		}
		byGroup[item.GroupID] = append(byGroup[item.GroupID], AdminUserModelView{
			ID:               item.ID,
			GroupID:          item.GroupID,
			Name:             item.Name,
			Capabilities:     modelCapabilities,
			CreditCost:       CentsToCredits(item.CreditCost),
			BillingMode:      item.BillingMode,
			PriceTiers:       PriceTiersToCredits(item.PriceTiers),
			DefaultQuality:   item.DefaultQuality,
			MJFastMultiplier: MJFastMultiplierValue(item.MJFastMultiplierBps),
			SortOrder:        item.SortOrder,
			Enabled:          item.Enabled,
			Candidates:       candidates,
		})
	}

	views := make([]AdminUserModelGroupView, 0, len(groups))
	for _, group := range groups {
		groupModels := byGroup[group.ID]
		if groupModels == nil {
			groupModels = []AdminUserModelView{}
		}
		views = append(views, AdminUserModelGroupView{
			ID:        group.ID,
			Name:      group.Name,
			SortOrder: group.SortOrder,
			Enabled:   group.Enabled,
			Models:    groupModels,
		})
	}
	return views, nil
}

// ListPublic 只给启用分组下的启用模型，供用户端按分组展示。
func (s *UserModelService) ListPublic() ([]PublicUserModelGroupView, error) {
	var groups []model.UserModelGroup
	if err := s.db.Where("enabled = ?", true).Order("sort_order ASC, created_at ASC").Find(&groups).Error; err != nil {
		return nil, err
	}
	if len(groups) == 0 {
		return []PublicUserModelGroupView{}, nil
	}
	var rows []model.UserModel
	if err := s.db.Where("enabled = ?", true).Order("sort_order ASC, created_at ASC").Find(&rows).Error; err != nil {
		return nil, err
	}
	capabilities, err := s.capabilitiesByUserModel()
	if err != nil {
		return nil, err
	}
	views := make([]PublicUserModelGroupView, 0, len(groups))
	for _, group := range groups {
		models := make([]PublicUserModelView, 0)
		for _, item := range rows {
			if item.GroupID != group.ID {
				continue
			}
			modelCapabilities := capabilities[item.ID]
			if modelCapabilities == nil {
				modelCapabilities = []string{}
			}
			models = append(models, PublicUserModelView{
				PricingVersion:   UserModelPricingVersion(item),
				ID:               item.ID,
				Name:             item.Name,
				Capabilities:     modelCapabilities,
				CreditCost:       CentsToCredits(item.CreditCost),
				BillingMode:      item.BillingMode,
				PriceTiers:       PriceTiersToCredits(item.PriceTiers),
				DefaultQuality:   item.DefaultQuality,
				MJFastMultiplier: MJFastMultiplierValue(item.MJFastMultiplierBps),
				GroupID:          group.ID,
				GroupName:        group.Name,
			})
		}
		// 分组下没有可用模型就不展示，避免用户点进去是空的。
		if len(models) == 0 {
			continue
		}
		views = append(views, PublicUserModelGroupView{ID: group.ID, Name: group.Name, Models: models})
	}
	return views, nil
}

// ResolveCandidates 返回某个用户模型按顺序可用的渠道模型；停用的渠道或模型会被跳过。
func (s *UserModelService) ResolveCandidates(userModelID string, capabilities ...string) ([]ResolvedCandidate, error) {
	var item model.UserModel
	if err := s.db.Model(&model.UserModel{}).Select("user_models.*").
		Joins("JOIN user_model_groups g ON g.id = user_models.group_id").
		Where("user_models.id = ? AND user_models.enabled = ? AND g.enabled = ?", userModelID, true, true).First(&item).Error; err != nil {
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		return nil, ErrUserModelNotFound
	}
	pricing := userModelPricingView(item)

	type row struct {
		ChannelID    string
		ModelName    string
		APIFormat    string
		Capabilities string
	}
	var rows []row
	if err := s.db.Raw(`
		SELECT cr.id AS channel_id, cm.model_name, cr.api_format, cm.capabilities
		FROM user_model_candidates c
		JOIN channel_models cm ON cm.id = c.channel_model_id
		JOIN channel_credentials cr ON cr.id = cm.credential_id
		JOIN channels ch ON ch.id = cr.channel_id
		WHERE c.user_model_id = ? AND ch.enabled = ? AND cr.enabled = ? AND cm.enabled = ?
		ORDER BY c.sort_order ASC, c.created_at ASC`, userModelID, true, true, true).Scan(&rows).Error; err != nil {
		return nil, err
	}
	out := make([]ResolvedCandidate, 0, len(rows))
	for _, item := range rows {
		var supported []string
		if err := json.Unmarshal([]byte(item.Capabilities), &supported); err != nil {
			return nil, err
		}
		if len(capabilities) > 0 && capabilities[0] != "" && !slices.Contains(supported, capabilities[0]) {
			continue
		}
		out = append(out, ResolvedCandidate{
			Capabilities: supported,
			Pricing:      pricing,
			ChannelID:    item.ChannelID,
			ModelID:      item.ChannelID + "::" + item.ModelName,
			ModelName:    item.ModelName,
			APIFormat:    item.APIFormat,
		})
	}
	return out, nil
}

func (s *UserModelService) SaveGroup(input UserModelGroupInput) (string, error) {
	name := strings.TrimSpace(input.Name)
	if name == "" {
		return "", errors.New("分组名称不能为空")
	}
	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = newID()
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	now := time.Now()
	err := s.db.Exec(`INSERT INTO user_model_groups (id, name, sort_order, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, sort_order = EXCLUDED.sort_order,
			enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at`,
		id, name, input.SortOrder, enabled, now, now).Error
	return id, err
}

func (s *UserModelService) DeleteGroup(id string) error {
	return s.db.Transaction(func(tx *gorm.DB) error {
		var models []model.UserModel
		if err := tx.Where("group_id = ?", id).Find(&models).Error; err != nil {
			return err
		}
		for _, item := range models {
			if err := tx.Where("user_model_id = ?", item.ID).Delete(&model.UserModelCandidate{}).Error; err != nil {
				return err
			}
		}
		if err := tx.Where("group_id = ?", id).Delete(&model.UserModel{}).Error; err != nil {
			return err
		}
		return tx.Where("id = ?", id).Delete(&model.UserModelGroup{}).Error
	})
}

// UserModelBatchItem 是批量添加里的一条：用户模型名 + 按顺序的候选渠道模型。
type UserModelBatchItem struct {
	Name            string   `json:"name"`
	ChannelModelIDs []string `json:"channelModelIds"`
}

// UserModelBatchInput 是批量添加用户模型的入参。
type UserModelBatchInput struct {
	GroupID     string               `json:"groupId"`
	CreditCost  float64              `json:"creditCost"`
	BillingMode string               `json:"billingMode"`
	Items       []UserModelBatchItem `json:"items"`
}

// SaveBatch 批量创建用户模型并写入候选。
// 同名渠道模型由前端合并成一条，候选顺序就是失败重试顺序。
func (s *UserModelService) SaveBatch(input UserModelBatchInput) (int, error) {
	if strings.TrimSpace(input.GroupID) == "" {
		return 0, errors.New("请选择所属分组")
	}
	if len(input.Items) == 0 {
		return 0, errors.New("请选择要添加的渠道模型")
	}
	var groupCount int64
	if err := s.db.Model(&model.UserModelGroup{}).Where("id = ?", strings.TrimSpace(input.GroupID)).Count(&groupCount).Error; err != nil {
		return 0, err
	}
	if groupCount == 0 {
		return 0, ErrUserModelGroupNotFound
	}
	var base int64
	if err := s.db.Model(&model.UserModel{}).Where("group_id = ?", input.GroupID).Count(&base).Error; err != nil {
		return 0, err
	}
	seen := map[string]bool{}
	created := 0
	for index, item := range input.Items {
		name := strings.TrimSpace(item.Name)
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		// 先校验候选协议一致，避免模型建了一半才发现候选不合法。
		if err := s.ensureSameAPIFormat(item.ChannelModelIDs); err != nil {
			return created, fmt.Errorf("%s：%w", name, err)
		}
		id, err := s.SaveModel(UserModelInput{
			GroupID:     input.GroupID,
			Name:        name,
			CreditCost:  input.CreditCost,
			BillingMode: input.BillingMode,
			SortOrder:   int(base) + index,
			Enabled:     nil,
		})
		if err != nil {
			return created, err
		}
		if err := s.SetCandidates(id, item.ChannelModelIDs); err != nil {
			_ = s.DeleteModel(id)
			return created, fmt.Errorf("%s：%w", name, err)
		}
		created++
	}
	return created, nil
}
func (s *UserModelService) SaveModel(input UserModelInput) (string, error) {
	name := strings.TrimSpace(input.Name)
	if name == "" {
		return "", errors.New("模型名称不能为空")
	}
	if strings.TrimSpace(input.GroupID) == "" {
		return "", errors.New("请选择所属分组")
	}
	var groupCount int64
	if err := s.db.Model(&model.UserModelGroup{}).Where("id = ?", strings.TrimSpace(input.GroupID)).Count(&groupCount).Error; err != nil {
		return "", err
	}
	if groupCount == 0 {
		return "", ErrUserModelGroupNotFound
	}
	// 能力由候选渠道模型决定，这里先存空数组，保存候选后再同步。
	capabilities := []string{}
	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = newID()
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	billingMode := strings.TrimSpace(input.BillingMode)
	if billingMode != "per_second" {
		billingMode = "per_call"
	}
	creditCost, err := CreditsToCents(input.CreditCost)
	if err != nil {
		return "", err
	}
	priceTiers, err := PriceTiersToCents(input.PriceTiers)
	if err != nil {
		return "", err
	}
	defaultQuality, err := NormalizeDefaultQuality(input.DefaultQuality)
	if err != nil {
		return "", err
	}
	if defaultQuality != "" {
		if _, ok := priceTiers[defaultQuality]; !ok {
			return "", errors.New("默认清晰度必须配置对应价格")
		}
	}
	mjFastMultiplierBps, err := NormalizeMJFastMultiplierBps(input.MJFastMultiplier)
	if err != nil {
		return "", err
	}
	now := time.Now()
	row := model.UserModel{
		ID:                  id,
		GroupID:             input.GroupID,
		Name:                name,
		Capabilities:        capabilities,
		CreditCost:          creditCost,
		BillingMode:         billingMode,
		PriceTiers:          priceTiers,
		DefaultQuality:      defaultQuality,
		MJFastMultiplierBps: mjFastMultiplierBps,
		SortOrder:           input.SortOrder,
		Enabled:             enabled,
		CreatedAt:           now,
		UpdatedAt:           now,
	}
	err = s.db.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "id"}},
		DoUpdates: clause.AssignmentColumns([]string{
			"group_id", "name", "capabilities", "credit_cost", "billing_mode", "price_tiers",
			"default_quality", "mj_fast_multiplier_bps", "sort_order", "enabled", "updated_at",
		}),
	}).Create(&row).Error
	if err != nil {
		return "", err
	}
	if err := s.syncCapabilities(s.db, id); err != nil {
		return "", err
	}
	return id, nil
}

func (s *UserModelService) DeleteModel(id string) error {
	return s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("user_model_id = ?", id).Delete(&model.UserModelCandidate{}).Error; err != nil {
			return err
		}
		return tx.Where("id = ?", id).Delete(&model.UserModel{}).Error
	})
}

// SetCandidates 整体替换候选列表，数组顺序就是重试顺序。
func (s *UserModelService) SetCandidates(userModelID string, channelModelIDs []string) error {
	if err := s.ensureSameAPIFormat(channelModelIDs); err != nil {
		return err
	}
	return s.db.Transaction(func(tx *gorm.DB) error {
		var count int64
		if err := tx.Model(&model.UserModel{}).Where("id = ?", userModelID).Count(&count).Error; err != nil {
			return err
		}
		if count == 0 {
			return ErrUserModelNotFound
		}
		if err := tx.Where("user_model_id = ?", userModelID).Delete(&model.UserModelCandidate{}).Error; err != nil {
			return err
		}
		now := time.Now()
		seen := map[string]bool{}
		order := 0
		for _, channelModelID := range channelModelIDs {
			channelModelID = strings.TrimSpace(channelModelID)
			if channelModelID == "" || seen[channelModelID] {
				continue
			}
			seen[channelModelID] = true
			row := model.UserModelCandidate{
				ID:             newID(),
				UserModelID:    userModelID,
				ChannelModelID: channelModelID,
				SortOrder:      order,
				CreatedAt:      now,
			}
			if err := tx.Create(&row).Error; err != nil {
				return err
			}
			order++
		}
		// 候选变了，能力并集跟着变。
		return s.syncCapabilities(tx, userModelID)
	})
}

// capabilityOrder 是并集的展示顺序，和后台能力标签一致。
var capabilityOrder = []string{"text", "image", "video", "audio", "file"}

// unionCapabilities 把多个渠道模型的能力合成一个有序、去重的列表。
func unionCapabilities(sets [][]string) []string {
	seen := map[string]bool{}
	for _, list := range sets {
		for _, value := range list {
			if value != "" {
				seen[value] = true
			}
		}
	}
	out := make([]string, 0, len(seen))
	for _, value := range capabilityOrder {
		if seen[value] {
			out = append(out, value)
			delete(seen, value)
		}
	}
	// 未在固定顺序里的能力也要带上，按字典序稳定输出。
	rest := make([]string, 0, len(seen))
	for value := range seen {
		rest = append(rest, value)
	}
	sort.Strings(rest)
	return append(out, rest...)
}

// capabilitiesByUserModel 读取每个用户模型候选渠道模型的能力并集。
func (s *UserModelService) capabilitiesByUserModel() (map[string][]string, error) {
	type row struct {
		UserModelID  string
		Capabilities string
	}
	var rows []row
	if err := s.db.Raw(`
		SELECT c.user_model_id, cm.capabilities::text AS capabilities
		FROM user_model_candidates c
		JOIN channel_models cm ON cm.id = c.channel_model_id
		JOIN channel_credentials cr ON cr.id = cm.credential_id
		JOIN channels ch ON ch.id = cr.channel_id
		WHERE cm.enabled = ? AND cr.enabled = ? AND ch.enabled = ?`, true, true, true).Scan(&rows).Error; err != nil {
		return nil, err
	}
	grouped := map[string][][]string{}
	for _, item := range rows {
		var list []string
		if err := json.Unmarshal([]byte(item.Capabilities), &list); err != nil {
			continue
		}
		grouped[item.UserModelID] = append(grouped[item.UserModelID], list)
	}
	out := make(map[string][]string, len(grouped))
	for id, sets := range grouped {
		out[id] = unionCapabilities(sets)
	}
	return out, nil
}

// syncCapabilities 把候选渠道模型的能力并集写回 user_models.capabilities（读接口也会实时算，双保险）。
func (s *UserModelService) syncCapabilities(tx *gorm.DB, userModelID string) error {
	var rows []struct {
		Capabilities string
	}
	if err := tx.Raw(`
		SELECT cm.capabilities::text AS capabilities
		FROM user_model_candidates c
		JOIN channel_models cm ON cm.id = c.channel_model_id
		WHERE c.user_model_id = ?`, userModelID).Scan(&rows).Error; err != nil {
		return err
	}
	sets := make([][]string, 0, len(rows))
	for _, row := range rows {
		var list []string
		if err := json.Unmarshal([]byte(row.Capabilities), &list); err == nil {
			sets = append(sets, list)
		}
	}
	payload, err := json.Marshal(unionCapabilities(sets))
	if err != nil {
		return err
	}
	return tx.Exec(`UPDATE user_models SET capabilities = ?::jsonb, updated_at = NOW() WHERE id = ?`, string(payload), userModelID).Error
}

// SyncUserModelCapabilitiesForChannelModel 在渠道模型的能力变更后，重算引用它的用户模型能力并集。
func SyncUserModelCapabilitiesForChannelModel(db *gorm.DB, channelModelID string) error {
	var ids []string
	if err := db.Raw(`SELECT DISTINCT user_model_id FROM user_model_candidates WHERE channel_model_id = ?`, channelModelID).Scan(&ids).Error; err != nil {
		return err
	}
	service := &UserModelService{db: db}
	for _, id := range ids {
		if err := service.syncCapabilities(db, id); err != nil {
			return err
		}
	}
	return nil
}

// ensureSameAPIFormat 同一个用户模型的候选必须使用相同协议。
// 不同协议（如 minimax 与 sd）的视频参数完全不同，混在一起时前端无法显示正确参数。
func (s *UserModelService) ensureSameAPIFormat(channelModelIDs []string) error {
	if len(channelModelIDs) < 2 {
		return nil
	}
	type row struct {
		APIFormat string
	}
	var rows []row
	if err := s.db.Raw(`SELECT DISTINCT cr.api_format AS api_format
		FROM channel_models cm JOIN channel_credentials cr ON cr.id = cm.credential_id
		WHERE cm.id IN ?`, channelModelIDs).Scan(&rows).Error; err != nil {
		return err
	}
	if len(rows) <= 1 {
		return nil
	}
	formats := make([]string, 0, len(rows))
	for _, item := range rows {
		formats = append(formats, item.APIFormat)
	}
	return fmt.Errorf("同一用户模型的候选必须使用相同的接口协议，当前选了 %s；请按协议拆分成多个用户模型", strings.Join(formats, " / "))
}
