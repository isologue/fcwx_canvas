package service

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/infinite-canvas/server/internal/model"
)

// ErrUserModelNotFound 表示用户模型不存在或已被删除。
var ErrUserModelNotFound = errors.New("用户模型不存在")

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
	ID           string                   `json:"id"`
	GroupID      string                   `json:"groupId"`
	Name         string                   `json:"name"`
	Capabilities []string                 `json:"capabilities"`
	CreditCost   int64                    `json:"creditCost"`
	BillingMode  string                   `json:"billingMode"`
	SortOrder    int                      `json:"sortOrder"`
	Enabled      bool                     `json:"enabled"`
	Candidates   []UserModelCandidateView `json:"candidates"`
}

type AdminUserModelGroupView struct {
	ID        string               `json:"id"`
	Name      string               `json:"name"`
	SortOrder int                  `json:"sortOrder"`
	Enabled   bool                 `json:"enabled"`
	Models    []AdminUserModelView `json:"models"`
}

type PublicUserModelView struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Capabilities []string `json:"capabilities"`
	CreditCost   int64    `json:"creditCost"`
	BillingMode  string   `json:"billingMode"`
	GroupID      string   `json:"groupId"`
	GroupName    string   `json:"groupName"`
}

type PublicUserModelGroupView struct {
	ID     string                `json:"id"`
	Name   string                `json:"name"`
	Models []PublicUserModelView `json:"models"`
}

// ResolvedCandidate 是实际要请求的渠道模型，ModelID 即前端用的 "<channelId>::<modelName>"。
type ResolvedCandidate struct {
	ChannelID string `json:"channelId"`
	ModelID   string `json:"modelId"`
	ModelName string `json:"modelName"`
}

type UserModelGroupInput struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	SortOrder int    `json:"sortOrder"`
	Enabled   *bool  `json:"enabled"`
}

type UserModelInput struct {
	ID           string   `json:"id"`
	GroupID      string   `json:"groupId"`
	Name         string   `json:"name"`
	Capabilities []string `json:"capabilities"`
	CreditCost   int64    `json:"creditCost"`
	BillingMode  string   `json:"billingMode"`
	SortOrder    int      `json:"sortOrder"`
	Enabled      *bool    `json:"enabled"`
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
		ID             string
		UserModelID    string
		ChannelModelID string
		SortOrder      int
		ChannelID      string
		ChannelName    string
		ModelName      string
		ChannelEnabled bool
		ModelEnabled   bool
	}
	var rows []candidateRow
	if len(candidates) > 0 {
		if err := s.db.Raw(`
			SELECT c.id, c.user_model_id, c.channel_model_id, c.sort_order,
			       ch.id AS channel_id, ch.name AS channel_name, cm.model_name,
			       ch.enabled AS channel_enabled, cm.enabled AS model_enabled
			FROM user_model_candidates c
			JOIN channel_models cm ON cm.id = c.channel_model_id
			JOIN channels ch ON ch.id = cm.channel_id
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
			ChannelName:    row.ChannelName,
			ModelName:      row.ModelName,
			Enabled:        row.ChannelEnabled && row.ModelEnabled,
			SortOrder:      row.SortOrder,
		})
	}

	byGroup := map[string][]AdminUserModelView{}
	for _, item := range models {
		candidates := byModel[item.ID]
		if candidates == nil {
			candidates = []UserModelCandidateView{}
		}
		byGroup[item.GroupID] = append(byGroup[item.GroupID], AdminUserModelView{
			ID:           item.ID,
			GroupID:      item.GroupID,
			Name:         item.Name,
			Capabilities: item.Capabilities,
			CreditCost:   item.CreditCost,
			BillingMode:  item.BillingMode,
			SortOrder:    item.SortOrder,
			Enabled:      item.Enabled,
			Candidates:   candidates,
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
	views := make([]PublicUserModelGroupView, 0, len(groups))
	for _, group := range groups {
		models := make([]PublicUserModelView, 0)
		for _, item := range rows {
			if item.GroupID != group.ID {
				continue
			}
			models = append(models, PublicUserModelView{
				ID:           item.ID,
				Name:         item.Name,
				Capabilities: item.Capabilities,
				CreditCost:   item.CreditCost,
				BillingMode:  item.BillingMode,
				GroupID:      group.ID,
				GroupName:    group.Name,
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
func (s *UserModelService) ResolveCandidates(userModelID string) ([]ResolvedCandidate, error) {
	var exists int64
	if err := s.db.Model(&model.UserModel{}).Where("id = ? AND enabled = ?", userModelID, true).Count(&exists).Error; err != nil {
		return nil, err
	}
	if exists == 0 {
		return nil, ErrUserModelNotFound
	}

	type row struct {
		ChannelID string
		ModelName string
	}
	var rows []row
	if err := s.db.Raw(`
		SELECT ch.id AS channel_id, cm.model_name
		FROM user_model_candidates c
		JOIN channel_models cm ON cm.id = c.channel_model_id
		JOIN channels ch ON ch.id = cm.channel_id
		WHERE c.user_model_id = ? AND ch.enabled = ? AND cm.enabled = ?
		ORDER BY c.sort_order ASC, c.created_at ASC`, userModelID, true, true).Scan(&rows).Error; err != nil {
		return nil, err
	}
	out := make([]ResolvedCandidate, 0, len(rows))
	for _, item := range rows {
		out = append(out, ResolvedCandidate{
			ChannelID: item.ChannelID,
			ModelID:   item.ChannelID + "::" + item.ModelName,
			ModelName: item.ModelName,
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

func (s *UserModelService) SaveModel(input UserModelInput) (string, error) {
	name := strings.TrimSpace(input.Name)
	if name == "" {
		return "", errors.New("模型名称不能为空")
	}
	if strings.TrimSpace(input.GroupID) == "" {
		return "", errors.New("请选择所属分组")
	}
	capabilities, ok := normalizeCapabilities(input.Capabilities)
	if !ok {
		return "", errors.New("至少选择一个能力")
	}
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
	capabilitiesJSON, err := json.Marshal(capabilities)
	if err != nil {
		return "", err
	}
	now := time.Now()
	err = s.db.Exec(`INSERT INTO user_models (id, group_id, name, capabilities, credit_cost, billing_mode, sort_order, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET group_id = EXCLUDED.group_id, name = EXCLUDED.name,
			capabilities = EXCLUDED.capabilities, credit_cost = EXCLUDED.credit_cost,
			billing_mode = EXCLUDED.billing_mode,
			sort_order = EXCLUDED.sort_order, enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at`,
		id, input.GroupID, name, string(capabilitiesJSON), input.CreditCost, billingMode, input.SortOrder, enabled, now, now).Error
	return id, err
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
		return nil
	})
}
