package service

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	"strings"
	"time"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

var (
	ErrPromptNotFound  = errors.New("提示词不存在")
	ErrPromptNoSources = errors.New("没有可用的提示词来源")
)

type PromptService struct {
	db *gorm.DB
}

func NewPromptService(db *gorm.DB) *PromptService {
	return &PromptService{db: db}
}

// PromptListItem 是下发给前端的提示词结构。
//
// data_json 里的字段（prompt/tags/description 等）直接平铺到顶层，
// 保持与前端既有类型一致，避免页面大改。
type PromptListItem map[string]any

// SourceBrief 只暴露来源的 id 与名称，用户侧不需要 url 等配置细节。
type SourceBrief struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Sources 读取启用的提示词来源。
func (s *PromptService) Sources() ([]SourceBrief, error) {
	all, err := s.allSources()
	if err != nil {
		return nil, err
	}
	out := make([]SourceBrief, 0, len(all))
	for _, item := range all {
		if item.Enabled {
			out = append(out, SourceBrief{ID: item.ID, Name: item.Name})
		}
	}
	return out, nil
}

// allSources 读 shared_configs 里 prompt_sources 配置的全部来源。
// 表里没有这条配置时使用内置来源；旧版本同步状态写回可能把来源清空，也按内置来源兜底。
func (s *PromptService) allSources() ([]model.PromptSource, error) {
	var raw string
	err := s.db.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = 'prompt_sources' LIMIT 1`).Scan(&raw).Error
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(raw) == "" || raw == "null" {
		return defaultPromptSources(), nil
	}
	var settings model.PromptSourceSettings
	if err := json.Unmarshal([]byte(raw), &settings); err != nil {
		return nil, fmt.Errorf("解析提示词来源配置失败: %w", err)
	}
	if len(settings.Sources) == 0 && len(settings.Statuses) > 0 {
		return defaultPromptSources(), nil
	}
	return settings.Sources, nil
}

// ListInput 是用户侧列表的查询条件。
type ListInput struct {
	Keyword  string
	Tags     []string
	SourceID string
	Category string
	HasImage *bool
	Compact  bool
	Page     int
	PageSize int
	IsAdmin  bool
}

// ListResult 与前端既有结构保持一致：items + 可选标签 + 总数 + 来源名称列表。
type ListResult struct {
	Items      []PromptListItem `json:"items"`
	Tags       []string         `json:"tags"`
	Total      int64            `json:"total"`
	Categories []string         `json:"categories"`
}

// List 查询用户可见的提示词。
//
// 普通用户只能看启用来源里的提示词；管理员指定 sourceId 时可以看任意来源，
// 方便在同步出问题时排查。
func (s *PromptService) List(input ListInput) (*ListResult, error) {
	all, err := s.allSources()
	if err != nil {
		return nil, err
	}
	enabledIDs := make([]string, 0, len(all))
	enabledNames := make([]string, 0, len(all))
	for _, item := range all {
		if item.Enabled {
			enabledIDs = append(enabledIDs, item.ID)
			enabledNames = append(enabledNames, item.Name)
		}
	}

	visibleIDs := enabledIDs
	if input.IsAdmin && input.SourceID != "" {
		visibleIDs = make([]string, 0, len(all))
		for _, item := range all {
			visibleIDs = append(visibleIDs, item.ID)
		}
	}
	if len(visibleIDs) == 0 {
		// 没有启用来源时返回空结果，避免下面的 IN 查询变成全表扫描。
		return &ListResult{Items: []PromptListItem{}, Tags: []string{}, Total: 0, Categories: enabledNames}, nil
	}

	page := input.Page
	if page < 1 {
		page = 1
	}
	pageSize := input.PageSize
	if pageSize < 1 {
		pageSize = 20
	}
	if pageSize > 1000 {
		pageSize = 1000
	}

	base := func() *gorm.DB {
		return s.db.Model(&model.PromptResource{}).
			Where("kind = ?", model.PromptKindPrompt).
			Where("status IN ?", []string{model.PromptStatusActive, model.PromptStatusMissing})
	}

	applyFilters := func(tx *gorm.DB, withKeyword bool) *gorm.DB {
		tx = tx.Where("source_id IN ?", visibleIDs)
		if input.SourceID != "" {
			tx = tx.Where("source_id = ?", input.SourceID)
		} else if input.Category != "" {
			tx = tx.Where("source_name = ?", input.Category)
		}
		if withKeyword && strings.TrimSpace(input.Keyword) != "" {
			like := "%" + strings.TrimSpace(input.Keyword) + "%"
			tx = tx.Where(
				`title ILIKE ? OR source_name ILIKE ? OR COALESCE(data_json->>'prompt', '') ILIKE ? OR COALESCE(data_json->>'description', '') ILIKE ?`,
				like, like, like, like,
			)
		}
		if withKeyword && len(input.Tags) > 0 {
			tx = tx.Where(
				`EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(data_json->'tags', '[]'::jsonb)) tag WHERE tag IN ?)`,
				input.Tags,
			)
		}
		if input.HasImage != nil {
			const coverExists = `EXISTS (SELECT 1 FROM prompt_resources cover WHERE cover.source_id = prompt_resources.source_id AND cover.identity_key = prompt_resources.identity_key AND cover.kind = 'image' AND cover.image_role = 'cover' AND cover.status <> 'admin_deleted')`
			if *input.HasImage {
				tx = tx.Where(coverExists)
			} else {
				tx = tx.Where("NOT " + coverExists)
			}
		}
		return tx
	}

	var total int64
	if err := applyFilters(base(), true).Count(&total).Error; err != nil {
		return nil, err
	}

	var rows []model.PromptResource
	err = applyFilters(base(), true).
		Order("updated_at DESC").Order("title ASC").
		Limit(pageSize).Offset((page - 1) * pageSize).
		Find(&rows).Error
	if err != nil {
		return nil, err
	}

	items, err := s.attachImages(rows, input.Compact, false)
	if err != nil {
		return nil, err
	}

	// 标签列表给前端做筛选下拉，按当前来源范围聚合。
	var tagRows []string
	err = applyFilters(base(), false).
		Select(`DISTINCT jsonb_array_elements_text(COALESCE(data_json->'tags', '[]'::jsonb)) AS tag`).
		Order("tag").Scan(&tagRows).Error
	if err != nil {
		return nil, err
	}
	tags := make([]string, 0, len(tagRows))
	for _, tag := range tagRows {
		if strings.TrimSpace(tag) != "" {
			tags = append(tags, tag)
		}
	}

	return &ListResult{Items: items, Tags: tags, Total: total, Categories: enabledNames}, nil
}

// attachImages 为每个提示词补上封面与参考图 URL。
//
// 图片与提示词靠 (source_id, identity_key) 关联，一次批量查完再分组，
// 避免每个提示词单独查一次。
func (s *PromptService) attachImages(rows []model.PromptResource, compact bool, public bool) ([]PromptListItem, error) {
	items := make([]PromptListItem, 0, len(rows))
	if len(rows) == 0 {
		return items, nil
	}

	type key struct{ sourceID, identityKey string }
	identities := make([]string, 0, len(rows))
	index := make(map[key]int, len(rows))
	for i, row := range rows {
		identities = append(identities, row.IdentityKey)
		index[key{row.SourceID, row.IdentityKey}] = i
	}

	var images []model.PromptResource
	err := s.db.Model(&model.PromptResource{}).
		Where("kind = ?", model.PromptKindImage).
		Where("image_role <> ?", model.PromptImageRoleThumb).
		Where("status <> ?", model.PromptStatusAdminDel).
		Where("identity_key IN ?", identities).
		Order("image_role").Order("image_index").
		Find(&images).Error
	if err != nil {
		return nil, err
	}

	type bundle struct {
		cover string
		thumb string
		refs  []string
		// 同一张图可能被来源重复列出（封面和参考图同 URL），按内容哈希去重。
		hashes map[string]bool
	}
	bundles := make(map[key]*bundle, len(rows))
	for _, image := range images {
		k := key{image.SourceID, image.IdentityKey}
		if _, ok := index[k]; !ok {
			continue
		}
		item, ok := bundles[k]
		if !ok {
			item = &bundle{hashes: map[string]bool{}}
			bundles[k] = item
		}
		duplicate := image.ContentHash != "" && item.hashes[image.ContentHash]
		if image.ContentHash != "" {
			item.hashes[image.ContentHash] = true
		}
		if image.ImageRole == model.PromptImageRoleCover {
			if item.cover == "" {
				if public {
					item.cover = ""
					item.thumb = promptPublicThumbURL(image.ID, image.ContentHash)
				} else {
					item.cover = versionedPromptURL(promptContentURL(image.ID), image.ContentHash)
					item.thumb = versionedPromptURL(promptThumbURL(image.ID), image.ContentHash)
				}
			}
			continue
		}
		if public || duplicate {
			continue
		}
		item.refs = append(item.refs, versionedPromptURL(promptContentURL(image.ID), image.ContentHash))
	}

	for _, row := range rows {
		item := PromptListItem{}
		if !compact && len(row.DataJSON) > 0 {
			_ = json.Unmarshal(row.DataJSON, &item)
		}
		item["id"] = row.PromptID
		item["title"] = row.Title
		item["sourceId"] = row.SourceID
		item["status"] = row.Status
		if !compact {
			item["category"] = row.SourceName
			item["githubUrl"] = row.SourceURL
		}
		if b, ok := bundles[key{row.SourceID, row.IdentityKey}]; ok {
			item["coverUrl"] = b.cover
			item["thumbUrl"] = b.thumb
			refs := b.refs
			if refs == nil {
				refs = []string{}
			}
			item["referenceImageUrls"] = refs
		} else {
			item["coverUrl"] = ""
			item["thumbUrl"] = ""
			item["referenceImageUrls"] = []string{}
		}
		items = append(items, item)
	}
	return items, nil
}

// Thumbnail 读取提示词封面缩略图；首次访问时生成并缓存到 prompt_resources。
func (s *PromptService) Thumbnail(id string, sourceIDs []string) (*PromptImage, error) {
	if sourceIDs != nil && len(sourceIDs) == 0 {
		return nil, ErrPromptNotFound
	}
	tx := s.db.Model(&model.PromptResource{}).
		Where("id = ?", id).
		Where("kind = ?", model.PromptKindImage).
		Where("image_role <> ?", model.PromptImageRoleThumb).
		Where("status <> ?", model.PromptStatusAdminDel).
		Where("content IS NOT NULL")
	if sourceIDs != nil {
		tx = tx.Where("source_id IN ?", sourceIDs)
	}
	var row model.PromptResource
	if err := tx.First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrPromptNotFound
		}
		return nil, err
	}

	thumbID := promptResourceID(row.SourceID, row.IdentityKey, model.PromptKindImage, model.PromptImageRoleThumb, 0)
	var thumb model.PromptResource
	err := s.db.Where("id = ? AND kind = ? AND status <> ?", thumbID, model.PromptKindImage, model.PromptStatusAdminDel).
		First(&thumb).Error
	if err == nil && len(thumb.Content) > 0 {
		return &PromptImage{MimeType: thumb.MimeType, Bytes: thumb.Bytes, Content: thumb.Content, ETag: thumb.ContentHash}, nil
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}

	content, mimeType, err := buildPromptThumbnail(row.Content, row.MimeType)
	if err != nil {
		// 无法解码时退回原图，不影响首页渲染。
		return &PromptImage{MimeType: row.MimeType, Bytes: row.Bytes, Content: row.Content, ETag: row.ContentHash}, nil
	}
	digest := sha256.Sum256(content)
	hash := hex.EncodeToString(digest[:])
	if err := s.db.Exec(`INSERT INTO prompt_resources
		(id, source_id, source_name, prompt_id, identity_key, kind, image_role, image_index, status, title, source_url, mime_type, bytes, content, content_hash, last_seen_at, updated_at)
		VALUES (?, ?, ?, ?, ?, 'image', 'thumb', 0, ?, ?, 'thumb', ?, ?, ?, ?, NOW(), NOW())
		ON CONFLICT (source_id, identity_key, kind, image_role, image_index) DO UPDATE SET
			status = EXCLUDED.status, title = EXCLUDED.title, mime_type = EXCLUDED.mime_type,
			bytes = EXCLUDED.bytes, content = EXCLUDED.content, content_hash = EXCLUDED.content_hash,
			last_seen_at = NOW(), updated_at = NOW()`,
		thumbID, row.SourceID, row.SourceName, row.PromptID, row.IdentityKey,
		model.PromptStatusActive, row.Title, mimeType, len(content), content, hash).Error; err != nil {
		return nil, err
	}
	return &PromptImage{MimeType: mimeType, Bytes: int64(len(content)), Content: content, ETag: hash}, nil
}

func buildPromptThumbnail(content []byte, mimeType string) ([]byte, string, error) {
	src, format, err := image.Decode(bytes.NewReader(content))
	if err != nil {
		return nil, "", err
	}
	bounds := src.Bounds()
	width, height := bounds.Dx(), bounds.Dy()
	const maxSide = 960
	resized := false
	var dst image.Image = src
	if width > maxSide || height > maxSide {
		scale := float64(maxSide) / float64(width)
		if height > width {
			scale = float64(maxSide) / float64(height)
		}
		targetWidth := int(float64(width) * scale)
		targetHeight := int(float64(height) * scale)
		if targetWidth < 1 {
			targetWidth = 1
		}
		if targetHeight < 1 {
			targetHeight = 1
		}
		scaled := image.NewRGBA(image.Rect(0, 0, targetWidth, targetHeight))
		draw.CatmullRom.Scale(scaled, scaled.Bounds(), src, bounds, draw.Over, nil)
		dst = scaled
		resized = true
	}
	if !resized && len(content) <= 200*1024 && format != "png" {
		return content, mimeType, nil
	}

	var buf bytes.Buffer
	outMime := "image/png"
	if format != "png" || !imageHasAlpha(src) {
		outMime = "image/jpeg"
		if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 85}); err != nil {
			return nil, "", err
		}
	} else if err := png.Encode(&buf, dst); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), outMime, nil
}

func imageHasAlpha(src image.Image) bool {
	bounds := src.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			_, _, _, alpha := src.At(x, y).RGBA()
			if alpha < 0xffff {
				return true
			}
		}
	}
	return false
}

// PublicHomepage 返回允许公开展示的提示词封面，仅包含标题和缩略图地址。
func (s *PromptService) PublicHomepage(limit int) ([]PromptListItem, error) {
	sources, public, err := s.publicHomepageSources()
	if err != nil || !public {
		return []PromptListItem{}, err
	}
	ids := make([]string, 0, len(sources))
	for _, source := range sources {
		ids = append(ids, source.ID)
	}
	if len(ids) == 0 {
		return []PromptListItem{}, nil
	}
	if limit <= 0 {
		limit = 120
	}
	if limit > 240 {
		limit = 240
	}
	var rows []model.PromptResource
	err = s.db.Model(&model.PromptResource{}).
		Where("kind = ? AND status = ?", model.PromptKindPrompt, model.PromptStatusActive).
		Where("source_id IN ?", ids).
		Where(`EXISTS (SELECT 1 FROM prompt_resources cover WHERE cover.source_id = prompt_resources.source_id AND cover.identity_key = prompt_resources.identity_key AND cover.kind = 'image' AND cover.image_role = 'cover' AND cover.status <> 'admin_deleted')`).
		Order("updated_at DESC").Order("title ASC").
		Limit(limit).
		Find(&rows).Error
	if err != nil {
		return nil, err
	}
	return s.attachImages(rows, true, true)
}

// PublicThumbnail 校验图片属于允许公开的来源后返回缩略图。
func (s *PromptService) PublicThumbnail(id string) (*PromptImage, error) {
	sources, public, err := s.publicHomepageSources()
	if err != nil {
		return nil, err
	}
	if !public || len(sources) == 0 {
		return nil, ErrPromptNotFound
	}
	ids := make([]string, 0, len(sources))
	for _, source := range sources {
		ids = append(ids, source.ID)
	}
	return s.Thumbnail(id, ids)
}

func (s *PromptService) publicHomepageSources() ([]model.PromptSource, bool, error) {
	var raw string
	if err := s.db.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = 'prompt_sources' LIMIT 1`).Scan(&raw).Error; err != nil {
		return nil, false, err
	}
	if strings.TrimSpace(raw) == "" || raw == "null" {
		return nil, false, nil
	}
	var settings model.PromptSourceSettings
	if err := json.Unmarshal([]byte(raw), &settings); err != nil {
		return nil, false, fmt.Errorf("解析提示词来源配置失败: %w", err)
	}
	if !settings.PublicHomepage {
		return nil, false, nil
	}
	sources := make([]model.PromptSource, 0, len(settings.Sources))
	for _, source := range settings.Sources {
		if source.Enabled {
			sources = append(sources, source)
		}
	}
	return sources, true, nil
}

func promptPublicThumbURL(id, hash string) string {
	return versionedPromptURL("/go-api/showcase/prompts/images/"+id+"?thumb=1", hash)
}

func promptContentURL(id string) string {
	return "/api/prompts/resources/" + id + "/content"
}

func promptThumbURL(id string) string {
	return promptContentURL(id) + "?thumb=1"
}

func versionedPromptURL(base, hash string) string {
	if hash == "" {
		return base
	}
	separator := "?"
	if strings.Contains(base, "?") {
		separator = "&"
	}
	return base + separator + "v=" + hash
}

// SetCover 允许管理员为提示词上传自定义封面；source_url=custom 用于同步时保留该图。
func (s *PromptService) SetCover(sourceID, promptID string, content []byte, mimeType string) (string, error) {
	sourceID = strings.TrimSpace(sourceID)
	promptID = strings.TrimSpace(promptID)
	if sourceID == "" || promptID == "" || len(content) == 0 {
		return "", ErrPromptNotFound
	}
	var prompt model.PromptResource
	if err := s.db.Where("source_id = ? AND prompt_id = ? AND kind = ? AND status <> ?",
		sourceID, promptID, model.PromptKindPrompt, model.PromptStatusAdminDel).
		First(&prompt).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return "", ErrPromptNotFound
		}
		return "", err
	}
	digest := sha256.Sum256(content)
	hash := hex.EncodeToString(digest[:])
	if err := s.db.Exec(`DELETE FROM prompt_resources WHERE source_id = ? AND identity_key = ? AND kind = 'image' AND image_role = ?`,
		sourceID, prompt.IdentityKey, model.PromptImageRoleThumb).Error; err != nil {
		return "", err
	}
	id := promptResourceID(sourceID, prompt.IdentityKey, model.PromptKindImage, model.PromptImageRoleCover, 0)
	if err := s.db.Exec(`INSERT INTO prompt_resources
		(id, source_id, source_name, prompt_id, identity_key, kind, image_role, image_index, status, title, source_url, mime_type, bytes, content, content_hash, last_seen_at, updated_at)
		VALUES (?, ?, ?, ?, ?, 'image', ?, 0, ?, ?, 'custom', ?, ?, ?, ?, NOW(), NOW())
		ON CONFLICT (source_id, identity_key, kind, image_role, image_index) DO UPDATE SET
			status = EXCLUDED.status, title = EXCLUDED.title, source_url = 'custom',
			mime_type = EXCLUDED.mime_type, bytes = EXCLUDED.bytes, content = EXCLUDED.content,
			content_hash = EXCLUDED.content_hash, last_seen_at = NOW(), updated_at = NOW()`,
		id, sourceID, prompt.SourceName, promptID, prompt.IdentityKey, model.PromptImageRoleCover,
		model.PromptStatusActive, prompt.Title, mimeType, len(content), content, hash).Error; err != nil {
		return "", err
	}
	return versionedPromptURL(promptContentURL(id), hash), nil
}

// PromptImage 是图片二进制与响应头需要的信息。
type PromptImage struct {
	MimeType string
	Bytes    int64
	Content  []byte
	ETag     string
}

// Image 读取提示词配图。sourceIDs 为 nil 表示不限制来源（管理员）。
func (s *PromptService) Image(id string, sourceIDs []string) (*PromptImage, error) {
	if sourceIDs != nil && len(sourceIDs) == 0 {
		return nil, ErrPromptNotFound
	}
	tx := s.db.Model(&model.PromptResource{}).
		Where("id = ?", id).
		Where("kind = ?", model.PromptKindImage).
		Where("status <> ?", model.PromptStatusAdminDel).
		Where("content IS NOT NULL")
	if sourceIDs != nil {
		tx = tx.Where("source_id IN ?", sourceIDs)
	}
	var row model.PromptResource
	if err := tx.First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrPromptNotFound
		}
		return nil, err
	}
	return &PromptImage{MimeType: row.MimeType, Bytes: row.Bytes, Content: row.Content, ETag: row.ContentHash}, nil
}

// AdminListInput 是管理端列表的查询条件。
type AdminListInput struct {
	Keyword  string
	SourceID string
	Status   string
	Page     int
	PageSize int
}

// AdminListResult 在用户侧结构上补充资源管理需要的统计字段。
type AdminListResult struct {
	Items      []map[string]any `json:"items"`
	Total      int64            `json:"total"`
	TotalBytes int64            `json:"totalBytes"`
	Sources    []SourceBrief    `json:"sources"`
}

// ListAdmin 查询管理端提示词列表，含图片数量与占用空间。
func (s *PromptService) ListAdmin(input AdminListInput) (*AdminListResult, error) {
	page := input.Page
	if page < 1 {
		page = 1
	}
	pageSize := input.PageSize
	if pageSize < 1 {
		pageSize = 20
	}

	base := func() *gorm.DB {
		return s.db.Model(&model.PromptResource{}).Where("kind = ?", model.PromptKindPrompt)
	}
	applyFilters := func(tx *gorm.DB) *gorm.DB {
		if input.SourceID != "" {
			tx = tx.Where("source_id = ?", input.SourceID)
		}
		if input.Status == model.PromptStatusActive || input.Status == model.PromptStatusMissing || input.Status == model.PromptStatusAdminDel {
			tx = tx.Where("status = ?", input.Status)
		}
		if strings.TrimSpace(input.Keyword) != "" {
			like := "%" + strings.TrimSpace(input.Keyword) + "%"
			tx = tx.Where(
				`title ILIKE ? OR source_name ILIKE ? OR COALESCE(data_json->>'prompt', '') ILIKE ?
				 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(data_json->'tags', '[]'::jsonb)) tag WHERE tag ILIKE ?)`,
				like, like, like, like,
			)
		}
		return tx
	}

	var total int64
	if err := applyFilters(base()).Count(&total).Error; err != nil {
		return nil, err
	}

	var rows []model.PromptResource
	if err := applyFilters(base()).Order("updated_at DESC").
		Limit(pageSize).Offset((page - 1) * pageSize).Find(&rows).Error; err != nil {
		return nil, err
	}

	items, err := s.attachImages(rows, false, false)
	if err != nil {
		return nil, err
	}

	// 图片数量与占用空间按 (source_id, identity_key) 汇总，供管理端显示。
	type statRow struct {
		SourceID    string
		IdentityKey string
		ImageCount  int64
		TotalBytes  int64
	}
	var stats []statRow
	if len(rows) > 0 {
		identities := make([]string, 0, len(rows))
		for _, row := range rows {
			identities = append(identities, row.IdentityKey)
		}
		if err := s.db.Model(&model.PromptResource{}).
			Select("source_id, identity_key, COUNT(*) AS image_count, COALESCE(SUM(bytes), 0) AS total_bytes").
			Where("kind = ?", model.PromptKindImage).
			Where("identity_key IN ?", identities).
			Group("source_id, identity_key").Scan(&stats).Error; err != nil {
			return nil, err
		}
	}

	type key struct{ sourceID, identityKey string }
	statMap := make(map[key]statRow, len(stats))
	for _, stat := range stats {
		statMap[key{stat.SourceID, stat.IdentityKey}] = stat
	}

	var totalBytes int64
	if err := s.db.Model(&model.PromptResource{}).
		Where("kind = ?", model.PromptKindImage).
		Where("content IS NOT NULL").
		Select("COALESCE(SUM(bytes), 0)").Scan(&totalBytes).Error; err != nil {
		return nil, err
	}

	all, err := s.allSources()
	if err != nil {
		return nil, err
	}
	sources := make([]SourceBrief, 0, len(all))
	for _, item := range all {
		sources = append(sources, SourceBrief{ID: item.ID, Name: item.Name})
	}

	out := make([]map[string]any, 0, len(rows))
	for i, row := range rows {
		entry := map[string]any{}
		for k, v := range items[i] {
			entry[k] = v
		}
		entry["resourceId"] = row.ID
		entry["sourceName"] = row.SourceName
		entry["identityKey"] = row.IdentityKey
		entry["lastSeenAt"] = formatOptionalTime(row.LastSeenAt)
		entry["deletedAt"] = formatOptionalTime(row.DeletedAt)
		entry["updatedAt"] = row.UpdatedAt.UTC().Format(time.RFC3339)
		stat := statMap[key{row.SourceID, row.IdentityKey}]
		entry["imageCount"] = stat.ImageCount
		entry["totalBytes"] = stat.TotalBytes
		out = append(out, entry)
	}

	return &AdminListResult{Items: out, Total: total, TotalBytes: totalBytes, Sources: sources}, nil
}

func formatOptionalTime(value *time.Time) string {
	if value == nil {
		return ""
	}
	return value.UTC().Format(time.RFC3339)
}

// Delete 标记删除提示词，并直接删掉它的配图。
//
// 采用标记删除而不是物理删除：保留 (source_id, identity_key) 记录，
// 下次同步时能识别出"管理员删过的不要再加回来"。
func (s *PromptService) Delete(ids []string) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	count := 0
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var bundles []model.PromptResource
		if err := tx.Clauses().Where("id IN ?", ids).Where("kind = ?", model.PromptKindPrompt).
			Find(&bundles).Error; err != nil {
			return err
		}
		for _, row := range bundles {
			if err := tx.Where("source_id = ? AND identity_key = ? AND kind = ?", row.SourceID, row.IdentityKey, model.PromptKindImage).
				Delete(&model.PromptResource{}).Error; err != nil {
				return err
			}
			updates := map[string]any{
				"status":       model.PromptStatusAdminDel,
				"source_url":   "",
				"data_json":    `{}`,
				"mime_type":    "",
				"bytes":        0,
				"content":      nil,
				"content_hash": "",
				"last_seen_at": nil,
				"deleted_at":   time.Now(),
				"updated_at":   time.Now(),
			}
			if err := tx.Model(&model.PromptResource{}).
				Where("source_id = ? AND identity_key = ? AND kind = ?", row.SourceID, row.IdentityKey, model.PromptKindPrompt).
				Updates(updates).Error; err != nil {
				return err
			}
			count++
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return count, nil
}
