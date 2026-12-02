package service

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
)

// ResourceAdminService 负责管理后台的素材查询与删除。
type ResourceAdminService struct {
	db *gorm.DB
}

func NewResourceAdminService(db *gorm.DB) *ResourceAdminService {
	return &ResourceAdminService{db: db}
}

// AdminResource 是对外的素材结构，字段与前端保持一致。
type AdminResource struct {
	UserID      string `json:"userId"`
	ResourceID  string `json:"resourceId"`
	Kind        string `json:"kind"`
	StorageKey  string `json:"storageKey"`
	Title       string `json:"title"`
	TextContent string `json:"textContent"`
	MimeType    string `json:"mimeType"`
	Bytes       int64  `json:"bytes"`
	Source      string `json:"source"`
	Metadata    any    `json:"metadata"`
	IsSaved     bool   `json:"isSaved"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
}

// ResourceStat 是按类型汇总的占用统计。
type ResourceStat struct {
	Kind  string `json:"kind"`
	Count int64  `json:"count"`
	Bytes int64  `json:"bytes"`
}

// ListAdminResourcesInput 是管理端查询条件。
type ListAdminResourcesInput struct {
	Page     int
	PageSize int
	Kind     string
	Saved    string
	Keyword  string
	UserID   string
	Source   string
	From     string
	To       string
}

// ListAdminResourcesResult 含分页结果与全站分类统计。
type ListAdminResourcesResult struct {
	Items []AdminResource `json:"items"`
	Total int64           `json:"total"`
	Stats []ResourceStat  `json:"stats"`
}

var resourceKinds = map[string]bool{"image": true, "video": true, "audio": true, "text": true}

// ListAdmin 查询素材列表。
func (s *ResourceAdminService) ListAdmin(input ListAdminResourcesInput) (*ListAdminResourcesResult, error) {
	page := input.Page
	if page < 1 {
		page = 1
	}
	pageSize := input.PageSize
	if pageSize != 20 && pageSize != 50 && pageSize != 100 {
		pageSize = 20
	}

	// 已删除的素材不再出现在管理列表里。
	base := func() *gorm.DB {
		return s.db.Table("user_resources AS r").
			Joins("JOIN app_users u ON u.id = r.user_id").
			Where("r.deleted_at IS NULL")
	}
	applyFilters := func(tx *gorm.DB) *gorm.DB {
		if resourceKinds[input.Kind] {
			tx = tx.Where("r.kind = ?", input.Kind)
		}
		if input.Saved == "true" || input.Saved == "false" {
			tx = tx.Where("r.is_saved = ?", input.Saved == "true")
		}
		if input.UserID != "" {
			tx = tx.Where("r.user_id = ?", input.UserID)
		}
		if input.Source != "" {
			tx = tx.Where("r.source = ?", input.Source)
		}
		if input.From != "" {
			if parsed, err := time.Parse(time.RFC3339, input.From); err == nil {
				tx = tx.Where("r.created_at >= ?", parsed)
			}
		}
		if input.To != "" {
			if parsed, err := time.Parse(time.RFC3339, input.To); err == nil {
				tx = tx.Where("r.created_at <= ?", parsed)
			}
		}
		if keyword := strings.TrimSpace(input.Keyword); keyword != "" {
			like := "%" + keyword + "%"
			tx = tx.Where("(r.title ILIKE ? OR r.storage_key ILIKE ? OR r.text_content ILIKE ? OR u.username ILIKE ? OR u.display_name ILIKE ?)",
				like, like, like, like, like)
		}
		return tx
	}

	var total int64
	if err := applyFilters(base()).Count(&total).Error; err != nil {
		return nil, err
	}

	type row struct {
		UserID       string
		ResourceID   string
		Kind         string
		StorageKey   *string
		Title        string
		TextContent  string
		MimeType     string
		Bytes        int64
		Source       string
		MetadataJSON []byte
		IsSaved      bool
		CreatedAt    time.Time
		UpdatedAt    time.Time
		Username     string
		DisplayName  string
	}
	var rows []row
	err := applyFilters(base()).
		Select(`r.user_id, r.resource_id, r.kind, r.storage_key, r.title, r.text_content, r.mime_type,
			r.bytes, r.source, r.metadata_json, r.is_saved, r.created_at, r.updated_at, u.username, u.display_name`).
		Order("r.created_at DESC").
		Limit(pageSize).Offset((page - 1) * pageSize).
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}

	items := make([]AdminResource, 0, len(rows))
	for _, item := range rows {
		storageKey := ""
		if item.StorageKey != nil {
			storageKey = *item.StorageKey
		}
		items = append(items, AdminResource{
			UserID:      item.UserID,
			ResourceID:  item.ResourceID,
			Kind:        item.Kind,
			StorageKey:  storageKey,
			Title:       item.Title,
			TextContent: item.TextContent,
			MimeType:    item.MimeType,
			Bytes:       item.Bytes,
			Source:      item.Source,
			Metadata:    decodeJSONOrNil(item.MetadataJSON),
			IsSaved:     item.IsSaved,
			CreatedAt:   item.CreatedAt.UTC().Format(time.RFC3339Nano),
			UpdatedAt:   item.UpdatedAt.UTC().Format(time.RFC3339Nano),
			Username:    item.Username,
			DisplayName: item.DisplayName,
		})
	}

	var stats []ResourceStat
	if err := s.db.Table("user_resources").
		Select("kind, COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes").
		Where("deleted_at IS NULL").
		Group("kind").Scan(&stats).Error; err != nil {
		return nil, err
	}

	return &ListAdminResourcesResult{Items: items, Total: total, Stats: stats}, nil
}

// AdminResourceRef 指定要删除的一条素材。
type AdminResourceRef struct {
	UserID     string `json:"userId"`
	ResourceID string `json:"resourceId"`
}

// DeleteResult 返回删除条数与释放空间。
type ResourceDeleteResult struct {
	Deleted int64 `json:"deleted"`
	Bytes   int64 `json:"bytes"`
}

// DeleteAdmin 标记删除素材，并清掉对应文件与预览缓存。
func (s *ResourceAdminService) DeleteAdmin(items []AdminResourceRef) (*ResourceDeleteResult, error) {
	result := &ResourceDeleteResult{}
	if len(items) == 0 {
		return result, nil
	}
	err := s.db.Transaction(func(tx *gorm.DB) error {
		for _, item := range items {
			var current struct {
				StorageKey *string
				Bytes      int64
			}
			if err := tx.Table("user_resources").
				Select("storage_key, bytes").
				Where("user_id = ? AND resource_id = ? AND deleted_at IS NULL", item.UserID, item.ResourceID).
				Scan(&current).Error; err != nil {
				return err
			}
			if current.StorageKey == nil && current.Bytes == 0 {
				// 没查到说明已被删或不存在，跳过即可。
				continue
			}
			if err := tx.Exec(`
				UPDATE user_resources SET deleted_at = NOW(), text_content = '', bytes = 0, updated_at = NOW()
				WHERE user_id = ? AND resource_id = ?`, item.UserID, item.ResourceID).Error; err != nil {
				return err
			}
			result.Deleted++
			result.Bytes += current.Bytes
			if current.StorageKey != nil && *current.StorageKey != "" {
				// 预览缓存与正文一起删，避免留下孤儿文件。
				keys := []string{*current.StorageKey, "preview:" + *current.StorageKey}
				if err := tx.Exec(`DELETE FROM user_files WHERE user_id = ? AND storage_key IN ?`, item.UserID, keys).Error; err != nil {
					return err
				}
			}
		}
		return nil
	})
	return result, err
}

// ClearAdmin 清空所有素材与文件。属于不可逆操作，仅管理员可用。
func (s *ResourceAdminService) ClearAdmin() (*ResourceDeleteResult, error) {
	result := &ResourceDeleteResult{}
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var stats struct {
			Count int64
			Bytes int64
		}
		if err := tx.Table("user_resources").
			Select("COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes").
			Where("deleted_at IS NULL").Scan(&stats).Error; err != nil {
			return err
		}
		if err := tx.Exec(`UPDATE user_resources SET deleted_at = NOW(), text_content = '', bytes = 0, updated_at = NOW() WHERE deleted_at IS NULL`).Error; err != nil {
			return err
		}
		if err := tx.Exec(`DELETE FROM user_files`).Error; err != nil {
			return err
		}
		result.Deleted = stats.Count
		result.Bytes = stats.Bytes
		return nil
	})
	return result, err
}

// RetentionSettings 是素材自动保留策略。
type RetentionSettings struct {
	ImageDays  int64 `json:"imageDays"`
	VideoDays  int64 `json:"videoDays"`
	AudioDays  int64 `json:"audioDays"`
	TextDays   int64 `json:"textDays"`
	LastRunAt  any   `json:"lastRunAt"`
	LastResult any   `json:"lastResult"`
}

// ReadRetentionSettings 读取保留策略；表里没有记录时返回全 0（表示不自动清理）。
func (s *ResourceAdminService) ReadRetentionSettings() (*RetentionSettings, error) {
	type row struct {
		ImageDays      *int64
		VideoDays      *int64
		AudioDays      *int64
		TextDays       *int64
		LastRunAt      *time.Time
		LastResultJSON []byte
	}
	var result row
	if err := s.db.Table("resource_retention_settings").Where("id = TRUE").Scan(&result).Error; err != nil {
		return nil, err
	}
	settings := &RetentionSettings{
		LastResult: decodeJSONOrNil(result.LastResultJSON),
	}
	if result.ImageDays != nil {
		settings.ImageDays = *result.ImageDays
	}
	if result.VideoDays != nil {
		settings.VideoDays = *result.VideoDays
	}
	if result.AudioDays != nil {
		settings.AudioDays = *result.AudioDays
	}
	if result.TextDays != nil {
		settings.TextDays = *result.TextDays
	}
	if result.LastRunAt != nil {
		settings.LastRunAt = result.LastRunAt.UTC().Format(time.RFC3339Nano)
	}
	return settings, nil
}

// WriteRetentionSettings 保存保留策略，天数限制在 0~36500。
func (s *ResourceAdminService) WriteRetentionSettings(imageDays, videoDays, audioDays, textDays int64) (*RetentionSettings, error) {
	clamp := func(value int64) int64 {
		if value < 0 {
			return 0
		}
		if value > 36500 {
			return 36500
		}
		return value
	}
	if err := s.db.Exec(`
		INSERT INTO resource_retention_settings (id, image_days, video_days, audio_days, text_days, updated_at)
		VALUES (TRUE, ?, ?, ?, ?, NOW())
		ON CONFLICT (id) DO UPDATE SET image_days = EXCLUDED.image_days, video_days = EXCLUDED.video_days,
			audio_days = EXCLUDED.audio_days, text_days = EXCLUDED.text_days, updated_at = NOW()`,
		clamp(imageDays), clamp(videoDays), clamp(audioDays), clamp(textDays)).Error; err != nil {
		return nil, err
	}
	return s.ReadRetentionSettings()
}

// ResourceContent 读取单条素材的内容，供管理端预览文本资源。
func (s *ResourceAdminService) ResourceContent(userID, resourceID string) (string, error) {
	var content string
	err := s.db.Table("user_resources").
		Select("text_content").
		Where("user_id = ? AND resource_id = ? AND deleted_at IS NULL", userID, resourceID).
		Scan(&content).Error
	return content, err
}

// Find 读取单条素材，供管理端预览与下载。
func (s *ResourceAdminService) Find(userID, resourceID string) (*AdminResource, error) {
	type row struct {
		UserID      string
		ResourceID  string
		Kind        string
		StorageKey  *string
		Title       string
		TextContent string
		MimeType    string
		Bytes       int64
		Source      string
		IsSaved     bool
		CreatedAt   time.Time
		UpdatedAt   time.Time
	}
	var item row
	if err := s.db.Table("user_resources").
		Select(`user_id, resource_id, kind, storage_key, title, text_content, mime_type,
			bytes, source, is_saved, created_at, updated_at`).
		Where("user_id = ? AND resource_id = ? AND deleted_at IS NULL", userID, resourceID).
		Scan(&item).Error; err != nil {
		return nil, err
	}
	if item.ResourceID == "" {
		return nil, errors.New("资源不存在")
	}
	storageKey := ""
	if item.StorageKey != nil {
		storageKey = *item.StorageKey
	}
	return &AdminResource{
		UserID:      item.UserID,
		ResourceID:  item.ResourceID,
		Kind:        item.Kind,
		StorageKey:  storageKey,
		Title:       item.Title,
		TextContent: item.TextContent,
		MimeType:    item.MimeType,
		Bytes:       item.Bytes,
		Source:      item.Source,
		IsSaved:     item.IsSaved,
		CreatedAt:   item.CreatedAt.UTC().Format(time.RFC3339Nano),
		UpdatedAt:   item.UpdatedAt.UTC().Format(time.RFC3339Nano),
	}, nil
}

// 清理任务用固定 advisory lock，避免多个实例同时清理。
const resourceCleanupLockID = 20260101

// CleanupResult 描述一次清理的结果。
type CleanupResult struct {
	Skipped bool           `json:"skipped"`
	Reason  string         `json:"reason,omitempty"`
	Result  map[string]any `json:"result,omitempty"`
}

// Cleanup 按保留策略删除过期素材。
//
// force 为 true 时忽略「24 小时内只跑一次」的限制，供管理后台手动触发。
// 不同实例通过 advisory lock 互斥，抢不到锁就跳过而不是排队。
func (s *ResourceAdminService) Cleanup(force bool) (*CleanupResult, error) {
	var output CleanupResult
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var locked bool
		if err := tx.Raw(`SELECT pg_try_advisory_xact_lock(?) AS locked`, resourceCleanupLockID).Scan(&locked).Error; err != nil {
			return err
		}
		if !locked {
			output = CleanupResult{Skipped: true, Reason: "已有清理任务运行中"}
			return nil
		}

		var setting struct {
			ImageDays int64
			VideoDays int64
			AudioDays int64
			TextDays  int64
			LastRunAt *time.Time
		}
		if err := tx.Raw(`SELECT image_days, video_days, audio_days, text_days, last_run_at
			FROM resource_retention_settings WHERE id = TRUE FOR UPDATE`).Scan(&setting).Error; err != nil {
			return err
		}
		if !force && setting.LastRunAt != nil && time.Since(*setting.LastRunAt) < 24*time.Hour {
			output = CleanupResult{Skipped: true, Reason: "今日已执行"}
			return nil
		}

		result := map[string]any{"runAt": time.Now().UTC().Format(time.RFC3339)}
		days := map[string]int64{
			"image": setting.ImageDays,
			"video": setting.VideoDays,
			"audio": setting.AudioDays,
			"text":  setting.TextDays,
		}
		for _, kind := range []string{"image", "video", "audio", "text"} {
			value := days[kind]
			if value <= 0 {
				result[kind] = map[string]int64{"count": 0, "bytes": 0}
				continue
			}
			// 一条 CTE 完成「选出过期项 → 标记删除 → 删除正文文件 → 统计」，
			// 避免多次往返且保证原子性。
			var removed struct {
				Count int64
				Bytes int64
			}
			if err := tx.Raw(`
				WITH expired AS (
					SELECT user_id, resource_id, bytes
					FROM user_resources
					WHERE kind = ? AND deleted_at IS NULL AND NOT is_saved
					  AND created_at < NOW() - (? * INTERVAL '1 day')
					FOR UPDATE
				), marked AS (
					UPDATE user_resources AS resource
					SET deleted_at = NOW(), text_content = '', bytes = 0, updated_at = NOW()
					FROM expired
					WHERE resource.user_id = expired.user_id AND resource.resource_id = expired.resource_id
					RETURNING resource.user_id, resource.storage_key, expired.bytes
				), deleted_files AS (
					DELETE FROM user_files AS file
					USING marked
					WHERE marked.storage_key IS NOT NULL AND file.user_id = marked.user_id
					  AND file.storage_key = ANY (ARRAY[marked.storage_key, 'preview:' || marked.storage_key])
				)
				SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM marked`,
				kind, value).Scan(&removed).Error; err != nil {
				return err
			}
			result[kind] = map[string]int64{"count": removed.Count, "bytes": removed.Bytes}
		}

		payload, marshalErr := json.Marshal(result)
		if marshalErr != nil {
			return marshalErr
		}
		if err := tx.Exec(`UPDATE resource_retention_settings
			SET last_run_at = NOW(), last_result_json = ?::jsonb, updated_at = NOW() WHERE id = TRUE`, string(payload)).Error; err != nil {
			return err
		}
		output = CleanupResult{Skipped: false, Result: result}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &output, nil
}
