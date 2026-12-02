package service

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
)

var ErrEmptyTextContent = errors.New("文本内容不能为空")

// UserDataService 负责用户素材库与生成记录的读写。
//
// 这类数据是前端直接维护的 JSON 数组，后端只做「整存整取 + 少量派生同步」，
// 不拆成关系表，避免每加一个字段就要改表结构。
type UserDataService struct {
	db *gorm.DB
}

func NewUserDataService(db *gorm.DB) *UserDataService {
	return &UserDataService{db: db}
}

// Assets 读取用户素材库，并标注出已被管理员删除的资源。
func (s *UserDataService) Assets(userID string) ([]any, error) {
	var raw string
	if err := s.db.Raw(`SELECT data_json::text FROM user_asset_data WHERE user_id = ? LIMIT 1`, userID).Scan(&raw).Error; err != nil {
		return nil, err
	}
	assets := make([]any, 0)
	if strings.TrimSpace(raw) != "" && raw != "null" {
		if err := json.Unmarshal([]byte(raw), &assets); err != nil {
			return nil, err
		}
	}
	return s.markDeletedAssets(userID, assets)
}

// SaveAssets 覆盖保存素材库，并把其中的资源同步成"已收藏"。
func (s *UserDataService) SaveAssets(userID string, assets []any) error {
	return s.db.Transaction(func(tx *gorm.DB) error {
		payload, err := json.Marshal(assets)
		if err != nil {
			return err
		}
		if err := tx.Exec(`
			INSERT INTO user_asset_data (user_id, data_json, updated_at)
			VALUES (?, ?::jsonb, NOW())
			ON CONFLICT (user_id) DO UPDATE SET data_json = EXCLUDED.data_json, updated_at = NOW()`,
			userID, payload).Error; err != nil {
			return err
		}
		return s.syncSavedResources(tx, userID, assets)
	})
}

// syncSavedResources 把素材库里出现的资源标记为已收藏，其余取消收藏。
func (s *UserDataService) syncSavedResources(tx *gorm.DB, userID string, assets []any) error {
	// 先全部取消，再按本次列表重新置位：素材库是整体覆盖的，这样最简单可靠。
	if err := tx.Exec(`UPDATE user_resources SET is_saved = FALSE, updated_at = NOW() WHERE user_id = ? AND is_saved`, userID).Error; err != nil {
		return err
	}
	for _, raw := range assets {
		asset, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		title, _ := asset["title"].(string)
		for _, storageKey := range assetStorageKeys(asset) {
			if err := tx.Exec(`
				UPDATE user_resources SET is_saved = TRUE,
					title = CASE WHEN ? <> '' THEN ? ELSE title END,
					updated_at = NOW()
				WHERE user_id = ? AND storage_key = ?`,
				title, title, userID, storageKey).Error; err != nil {
				return err
			}
		}
		// 文本素材没有 storageKey，直接登记成一条文本资源。
		if asset["kind"] == "text" {
			data, _ := asset["data"].(map[string]any)
			content, _ := data["content"].(string)
			if content != "" {
				assetID, _ := asset["id"].(string)
				source, _ := asset["source"].(string)
				createdAt, _ := asset["createdAt"].(string)
				if source == "" {
					source = "assets"
				}
				metadata, _ := asset["metadata"].(map[string]any)
				if _, err := s.registerText(tx, userID, RegisterTextInput{
					ResourceID: "text:" + assetID,
					Title:      title,
					Content:    content,
					Source:     source,
					CreatedAt:  createdAt,
					IsSaved:    true,
					Metadata:   metadata,
				}); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// markDeletedAssets 给已被删除的资源打上 resourceDeleted 标记。
func (s *UserDataService) markDeletedAssets(userID string, assets []any) ([]any, error) {
	if len(assets) == 0 {
		return assets, nil
	}
	idSet := make(map[string]bool)
	for _, raw := range assets {
		for _, id := range assetResourceIDs(raw) {
			idSet[id] = true
		}
	}
	if len(idSet) == 0 {
		return assets, nil
	}
	ids := make([]string, 0, len(idSet))
	for id := range idSet {
		ids = append(ids, id)
	}

	type row struct {
		ResourceID string
		StorageKey *string
	}
	var rows []row
	if err := s.db.Raw(`
		SELECT resource_id, storage_key FROM user_resources
		WHERE user_id = ? AND deleted_at IS NOT NULL
		  AND (resource_id IN ? OR storage_key IN ?)`,
		userID, ids, ids).Scan(&rows).Error; err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		// 没有删除记录时也要清掉旧的标记，避免资源恢复后仍显示已删除。
		return assets, nil
	}
	deleted := make(map[string]bool, len(rows)*2)
	for _, item := range rows {
		deleted[item.ResourceID] = true
		if item.StorageKey != nil {
			deleted[*item.StorageKey] = true
		}
	}

	out := make([]any, 0, len(assets))
	for _, raw := range assets {
		asset, ok := raw.(map[string]any)
		if !ok {
			out = append(out, raw)
			continue
		}
		metadata, _ := asset["metadata"].(map[string]any)
		if metadata == nil {
			metadata = map[string]any{}
		}
		hit := false
		for _, id := range assetResourceIDs(asset) {
			if deleted[id] {
				hit = true
				break
			}
		}
		if hit {
			metadata["resourceDeleted"] = true
			asset["metadata"] = metadata
		} else if metadata["resourceDeleted"] == true {
			delete(metadata, "resourceDeleted")
			asset["metadata"] = metadata
		}
		out = append(out, asset)
	}
	return out, nil
}

// RegisterTextInput 是登记文本资源的入参。
type RegisterTextInput struct {
	ResourceID string
	Title      string
	Content    string
	Source     string
	CreatedAt  string
	IsSaved    bool
	Metadata   map[string]any
}

// RegisterText 登记一条文本资源，供生成结果与素材库共用。
func (s *UserDataService) RegisterText(userID string, input RegisterTextInput) (string, error) {
	var resourceID string
	err := s.db.Transaction(func(tx *gorm.DB) error {
		id, err := s.registerText(tx, userID, input)
		resourceID = id
		return err
	})
	return resourceID, err
}

func (s *UserDataService) registerText(tx *gorm.DB, userID string, input RegisterTextInput) (string, error) {
	if strings.TrimSpace(input.Content) == "" {
		return "", ErrEmptyTextContent
	}
	resourceID := input.ResourceID
	if !strings.HasPrefix(resourceID, "text:") || resourceID == "text:" {
		resourceID = "text:" + newID()
	}
	title := strings.TrimSpace(input.Title)
	if title == "" {
		title = "文本资源"
	}
	source := input.Source
	if source == "" {
		source = "generated"
	}
	// 前端传来的时间若不是合法时间就退回到当前时间。
	createdAt := time.Now()
	if parsed, err := time.Parse(time.RFC3339, input.CreatedAt); err == nil {
		createdAt = parsed
	}
	metadata := input.Metadata
	if metadata == nil {
		metadata = map[string]any{}
	}
	payload, err := json.Marshal(metadata)
	if err != nil {
		return "", err
	}
	// 已删除的文本资源不覆盖，保持墓碑状态。
	if err := tx.Exec(`
		INSERT INTO user_resources (user_id, resource_id, kind, title, text_content, mime_type, bytes, source, metadata_json, is_saved, created_at, updated_at)
		VALUES (?, ?, 'text', ?, ?, 'text/plain', ?, ?, ?::jsonb, ?, ?, NOW())
		ON CONFLICT (user_id, resource_id) DO UPDATE SET
			title = EXCLUDED.title,
			text_content = EXCLUDED.text_content,
			bytes = EXCLUDED.bytes,
			source = EXCLUDED.source,
			metadata_json = user_resources.metadata_json || EXCLUDED.metadata_json,
			is_saved = EXCLUDED.is_saved,
			updated_at = NOW()
		WHERE user_resources.deleted_at IS NULL`,
		userID, resourceID, title, input.Content, len([]byte(input.Content)), source, payload, input.IsSaved, createdAt).Error; err != nil {
		return "", err
	}
	return resourceID, nil
}

// assetStorageKeys 深度遍历素材对象，收集其中所有 storageKey。
//
// 素材结构由前端决定，图片可能嵌在 data、files、children 等任意位置，
// 因此这里不能按固定字段取。
func assetStorageKeys(value any) []string {
	keys := make([]string, 0, 2)
	seen := make(map[string]bool)
	var visit func(any)
	visit = func(current any) {
		switch node := current.(type) {
		case []any:
			for _, item := range node {
				visit(item)
			}
		case map[string]any:
			if key, ok := node["storageKey"].(string); ok && key != "" && !seen[key] {
				seen[key] = true
				keys = append(keys, key)
			}
			for _, item := range node {
				visit(item)
			}
		}
	}
	visit(value)
	return keys
}

// assetResourceIDs 在 storageKey 之外补上文本资源的 ID。
func assetResourceIDs(asset any) []string {
	ids := assetStorageKeys(asset)
	if node, ok := asset.(map[string]any); ok {
		if node["kind"] == "text" {
			if id, ok := node["id"].(string); ok && id != "" {
				ids = append(ids, "text:"+id)
			}
		}
	}
	return ids
}
