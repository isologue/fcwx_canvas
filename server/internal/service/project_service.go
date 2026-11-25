package service

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/infinite-canvas/server/internal/model"
)

var ErrProjectNotFound = errors.New("画布不存在")

type ProjectService struct {
	db *gorm.DB
}

func NewProjectService(db *gorm.DB) *ProjectService {
	return &ProjectService{db: db}
}

// ProjectPayload 是前端保存画布时提交的完整结构，字段名沿用现有 JSON。
type ProjectPayload struct {
	ID              string          `json:"id"`
	Title           string          `json:"title"`
	CreatedAt       string          `json:"createdAt"`
	UpdatedAt       string          `json:"updatedAt"`
	Nodes           json.RawMessage `json:"nodes"`
	Connections     json.RawMessage `json:"connections"`
	ChatSessions    json.RawMessage `json:"chatSessions"`
	ActiveChatID    *string         `json:"activeChatId"`
	BackgroundMode  string          `json:"backgroundMode"`
	ShowImageInfo   bool            `json:"showImageInfo"`
	Viewport        json.RawMessage `json:"viewport"`
}

// ProjectSummary 是画布列表用的轻量结构，不含完整节点数据。
type ProjectSummary struct {
	ID              string  `json:"id"`
	Title           string  `json:"title"`
	NodeCount       int     `json:"nodeCount"`
	ConnectionCount int     `json:"connectionCount"`
	CreatedAt       string  `json:"createdAt"`
	UpdatedAt       string  `json:"updatedAt"`
	Thumbnail       *string `json:"thumbnail"`
}

// List 返回该用户的全部画布摘要，按更新时间倒序。
func (s *ProjectService) List(userID string) ([]ProjectSummary, error) {
	var rows []model.CanvasProject
	if err := s.db.Where("user_id = ?", userID).Order("updated_at DESC").Find(&rows).Error; err != nil {
		return nil, err
	}

	summaries := make([]ProjectSummary, 0, len(rows))
	for _, row := range rows {
		summaries = append(summaries, ProjectSummary{
			ID:              row.ProjectID,
			Title:           row.Title,
			NodeCount:       row.NodeCount,
			ConnectionCount: row.ConnectionCount,
			CreatedAt:       formatTime(row.CreatedAt),
			UpdatedAt:       formatTime(row.UpdatedAt),
		})
	}
	return summaries, nil
}

// Get 读取单个画布的完整数据。
func (s *ProjectService) Get(userID, projectID string) (map[string]any, error) {
	var row model.CanvasProject
	err := s.db.Where("user_id = ? AND project_id = ?", userID, projectID).First(&row).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrProjectNotFound
		}
		return nil, err
	}

	var data map[string]any
	if len(row.DataJSON) > 0 {
		if err := json.Unmarshal(row.DataJSON, &data); err != nil {
			return nil, err
		}
	}
	if data == nil {
		data = map[string]any{}
	}
	/*
	 * 空画布（刚建还没放节点）的 data_json 里 nodes / viewport 等字段可能是 null，
	 * 前端会直接读 project.nodes.length 和 project.viewport.x，遇到 null 就抛错并被弹回列表。
	 * 这里统一补齐默认结构，保证返回的字段类型稳定。
	 */
	if value, ok := data["nodes"]; !ok || value == nil {
		data["nodes"] = []any{}
	}
	if value, ok := data["connections"]; !ok || value == nil {
		data["connections"] = []any{}
	}
	if value, ok := data["chatSessions"]; !ok || value == nil {
		data["chatSessions"] = []any{}
	}
	if value, ok := data["viewport"]; !ok || value == nil {
		data["viewport"] = map[string]any{"x": 0, "y": 0, "k": 1}
	}
	// 以表列为准，避免 data_json 里的旧值覆盖掉真实标题和计数。
	data["id"] = row.ProjectID
	data["title"] = row.Title
	if _, ok := data["createdAt"]; !ok {
		data["createdAt"] = formatTime(row.CreatedAt)
	}
	if _, ok := data["updatedAt"]; !ok {
		data["updatedAt"] = formatTime(row.UpdatedAt)
	}
	// 资源被清理过的图片节点在这里修复回可用状态。
	s.RestoreImageResults(userID, data)
	return data, nil
}

// Save 新建或更新画布，使用 upsert 保证重复提交幂等。
func (s *ProjectService) Save(userID string, payload ProjectPayload) (ProjectSummary, error) {
	if strings.TrimSpace(payload.ID) == "" {
		return ProjectSummary{}, errors.New("缺少画布 ID")
	}

	title := strings.TrimSpace(payload.Title)
	if title == "" {
		title = "未命名画布"
	}

	nodeCount := countJSONArray(payload.Nodes)
	connectionCount := countJSONArray(payload.Connections)

	// data_json 保存前端完整结构，回读时原样返回，保证字段无损。
	record := map[string]any{
		"id":             payload.ID,
		"title":          title,
		"nodes":          payload.Nodes,
		"connections":    payload.Connections,
		"chatSessions":   payload.ChatSessions,
		"activeChatId":   payload.ActiveChatID,
		"backgroundMode": payload.BackgroundMode,
		"showImageInfo":  payload.ShowImageInfo,
		"viewport":       payload.Viewport,
	}
	if payload.CreatedAt != "" {
		record["createdAt"] = payload.CreatedAt
	}
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	record["updatedAt"] = now

	raw, err := json.Marshal(record)
	if err != nil {
		return ProjectSummary{}, err
	}

	nowTime := time.Now()
	row := model.CanvasProject{
		UserID:          userID,
		ProjectID:       payload.ID,
		Title:           title,
		NodeCount:       nodeCount,
		ConnectionCount: connectionCount,
		DataJSON:        json.RawMessage(raw),
		CreatedAt:       nowTime,
		UpdatedAt:       nowTime,
	}

	// 冲突时只更新可变字段，保留原始 created_at。
	err = s.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "user_id"}, {Name: "project_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"title", "node_count", "connection_count", "data_json", "updated_at"}),
	}).Create(&row).Error
	if err != nil {
		return ProjectSummary{}, err
	}

	var saved model.CanvasProject
	if err := s.db.Where("user_id = ? AND project_id = ?", userID, payload.ID).First(&saved).Error; err != nil {
		return ProjectSummary{}, err
	}
	return ProjectSummary{
		ID:              saved.ProjectID,
		Title:           saved.Title,
		NodeCount:       saved.NodeCount,
		ConnectionCount: saved.ConnectionCount,
		CreatedAt:       formatTime(saved.CreatedAt),
		UpdatedAt:       formatTime(saved.UpdatedAt),
	}, nil
}

// Delete 删除画布，不存在时视为成功以保持幂等。
func (s *ProjectService) Delete(userID, projectID string) error {
	return s.db.Where("user_id = ? AND project_id = ?", userID, projectID).Delete(&model.CanvasProject{}).Error
}

// DeleteMany 批量删除画布，供列表页多选删除使用。
func (s *ProjectService) DeleteMany(userID string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	return s.db.Where("user_id = ? AND project_id IN ?", userID, ids).Delete(&model.CanvasProject{}).Error
}

// Rename 只改标题，不动画布内容。
//
// 单独提供而不复用 Save，是因为重命名时前端只有新标题、没有完整的 nodes，
// 走 Save 会把节点覆盖成空。
func (s *ProjectService) Rename(userID, projectID, title string) (ProjectSummary, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return ProjectSummary{}, errors.New("画布名称不能为空")
	}
	var row model.CanvasProject
	if err := s.db.Where("user_id = ? AND project_id = ?", userID, projectID).First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ProjectSummary{}, ErrProjectNotFound
		}
		return ProjectSummary{}, err
	}
	if err := s.db.Model(&model.CanvasProject{}).
		Where("user_id = ? AND project_id = ?", userID, projectID).
		Updates(map[string]any{"title": title, "updated_at": time.Now()}).Error; err != nil {
		return ProjectSummary{}, err
	}
	return ProjectSummary{
		ID:              row.ProjectID,
		Title:           title,
		NodeCount:       row.NodeCount,
		ConnectionCount: row.ConnectionCount,
		CreatedAt:       formatTime(row.CreatedAt),
		UpdatedAt:       formatTime(time.Now()),
	}, nil
}

// RestoreImageResults 把画布里引用到"已被清理图片"的节点修复成可用状态。
//
// 生成图会同时写一条 user_resources 记录（metadata 里带 projectId / nodeId）。
// 资源被清理或节点内容丢失后，画布节点会停在失败态；这里用资源表里的最新记录
// 把 storageKey 与尺寸补回去，用户重新打开画布就能看到图。
func (s *ProjectService) RestoreImageResults(userID string, project map[string]any) {
	nodes, ok := project["nodes"].([]any)
	if !ok || len(nodes) == 0 {
		return
	}

	// 先收集画布里的图片节点 ID，没有图片节点就不用查库。
	imageNodeIDs := make(map[string]bool, len(nodes))
	for _, raw := range nodes {
		node, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if node["type"] != "image" {
			continue
		}
		if id, ok := node["id"].(string); ok && id != "" {
			imageNodeIDs[id] = true
		}
	}
	if len(imageNodeIDs) == 0 {
		return
	}

	projectID, _ := project["id"].(string)
	if projectID == "" {
		return
	}

	type resourceRow struct {
		StorageKey   string
		MimeType     string
		Bytes        int64
		MetadataJSON []byte
	}
	var rows []resourceRow
	// 只取仍存在于 user_files 的记录，避免恢复出指向已删除文件的 storageKey。
	err := s.db.Raw(`
		SELECT r.storage_key, r.mime_type, r.bytes, r.metadata_json
		FROM user_resources r
		WHERE r.user_id = ? AND r.kind = 'image' AND r.deleted_at IS NULL
		  AND r.storage_key IS NOT NULL AND r.metadata_json->>'projectId' = ?
		  AND EXISTS (SELECT 1 FROM user_files f WHERE f.user_id = r.user_id AND f.storage_key = r.storage_key)
		ORDER BY r.created_at DESC`, userID, projectID).Scan(&rows).Error
	if err != nil || len(rows) == 0 {
		return
	}

	type match struct {
		StorageKey string
		MimeType   string
		Bytes      int64
		Metadata   map[string]any
	}
	matches := make(map[string]match, len(rows))
	for _, row := range rows {
		var metadata map[string]any
		_ = json.Unmarshal(row.MetadataJSON, &metadata)
		if metadata == nil {
			continue
		}
		nodeID, _ := metadata["nodeId"].(string)
		if nodeID == "" || !imageNodeIDs[nodeID] {
			continue
		}
		if _, exists := matches[nodeID]; exists {
			continue
		}
		matches[nodeID] = match{StorageKey: row.StorageKey, MimeType: row.MimeType, Bytes: row.Bytes, Metadata: metadata}
	}
	if len(matches) == 0 {
		return
	}

	recoveredOrigins := make(map[string]bool, len(matches))
	for index, raw := range nodes {
		node, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id, _ := node["id"].(string)
		item, ok := matches[id]
		if !ok {
			continue
		}
		metadata, _ := node["metadata"].(map[string]any)
		if metadata == nil {
			metadata = map[string]any{}
		}
		if origin, ok := item.Metadata["originNodeId"].(string); ok && origin != "" {
			recoveredOrigins[origin] = true
		}
		// content 清空：前端拿 storageKey 走站内接口取图，不再内联 base64。
		metadata["content"] = ""
		metadata["storageKey"] = item.StorageKey
		metadata["status"] = "success"
		delete(metadata, "errorDetails")
		metadata["bytes"] = item.Bytes
		if item.MimeType != "" {
			metadata["mimeType"] = item.MimeType
		}
		if width, ok := positiveFloat(item.Metadata["width"]); ok {
			metadata["naturalWidth"] = width
		}
		if height, ok := positiveFloat(item.Metadata["height"]); ok {
			metadata["naturalHeight"] = height
		}
		node["metadata"] = metadata
		nodes[index] = node
	}

	// 源节点（生成图的原图节点）也一并置为成功，否则画布会显示失败态。
	for index, raw := range nodes {
		node, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id, _ := node["id"].(string)
		if !recoveredOrigins[id] {
			continue
		}
		metadata, _ := node["metadata"].(map[string]any)
		if metadata == nil {
			metadata = map[string]any{}
		}
		if metadata["status"] == "success" {
			continue
		}
		metadata["status"] = "success"
		delete(metadata, "errorDetails")
		node["metadata"] = metadata
		nodes[index] = node
	}
	project["nodes"] = nodes
}

func positiveFloat(value any) (float64, bool) {
	number, ok := value.(float64)
	if !ok || number <= 0 {
		return 0, false
	}
	return number, true
}

func countJSONArray(raw json.RawMessage) int {
	if len(raw) == 0 {
		return 0
	}
	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil {
		return 0
	}
	return len(items)
}

func formatTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	// 前端用 JS Date，精度只到毫秒。返回纳秒会让两边的 updatedAt 字符串不一致，
	// 进而被前端的脏判断误认为数据有变化。
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}
