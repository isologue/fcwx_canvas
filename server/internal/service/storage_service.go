package service

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

var (
	ErrFileNotFound = errors.New("文件不存在")
	ErrNotMediaFile = errors.New("该资源不是图片、视频或音频")
)

// 参考图单张上限，与上传入口保持一致。
const MaxReferenceImageBytes = 15 * 1024 * 1024

// 通用上传入口单次请求上限，与远端媒体 500MB 转存上限一致；参考图另有 15MB 限制。
// 画布上传的视频/音频等非图片资源不套用参考图 15MB 上限，但必须有整体上限避免无限读入内存。
const MaxUploadBytes = 500 * 1024 * 1024

// StorageService 负责用户文件的存取（内容存 PostgreSQL bytea）。
type StorageService struct {
	db     *gorm.DB
	webdav *WebdavService
}

func NewStorageService(db *gorm.DB, webdav *WebdavService) *StorageService {
	return &StorageService{db: db, webdav: webdav}
}

// StoredFile 是读取文件时需要的字段。
type StoredFile struct {
	MimeType string
	Bytes    int64
	Content  []byte
}

// SaveInput 是上传文件的入参。
type SaveInput struct {
	UserID     string
	StorageKey string
	// JobID 非空表示这份文件是某个生成任务的产物，会随文件内容一起落库。
	JobID    string
	MimeType string
	Title    string
	Source   string
	Metadata map[string]any
	Content  []byte
}

// Save 保存上传的文件并登记为素材，返回可公开访问的 WebDAV 地址（未启用时为空）。
func (s *StorageService) Save(input SaveInput) (string, error) {
	kind := mediaKind(input.MimeType, input.StorageKey)
	err := s.db.Transaction(func(tx *gorm.DB) error {
		// 只有媒体类资源才登记到素材表；生成图的预览缓存不占素材位。
		if kind != "" && !strings.HasPrefix(input.StorageKey, "preview:") {
			if err := upsertResource(tx, input, kind); err != nil {
				return err
			}
		}
		return upsertFile(tx, input.UserID, input.StorageKey, input.MimeType, int64(len(input.Content)), input.Content, input.JobID)
	})
	if err != nil {
		return "", err
	}

	// WebDAV 是可选的外部镜像，失败不应让上传整体失败，因此这里忽略错误。
	url, _ := s.webdav.Upload(input.UserID, input.StorageKey, input.MimeType, input.Source, input.Content)
	return url, nil
}

// SaveAuxFile 保存不进素材库的辅助文件（例如视频统一转成 H.264 时保留的原文件），
// 只写 user_files，不登记 user_resources，也不同步 WebDAV。
func (s *StorageService) SaveAuxFile(userID, storageKey, mimeType string, content []byte) error {
	return upsertFile(s.db, userID, storageKey, mimeType, int64(len(content)), content, "")
}

func upsertResource(tx *gorm.DB, input SaveInput, kind string) error {
	title := strings.TrimSpace(input.Title)
	metadata := input.Metadata
	if metadata == nil {
		metadata = map[string]any{}
	}
	// GORM 的 Save 语义会整体覆盖，这里用原生 SQL 才能做到「按需保留旧标题、
	// 合并 metadata」——与既有行为保持一致。
	sql := `
		INSERT INTO user_resources (user_id, resource_id, kind, storage_key, title, mime_type, bytes, source, metadata_json)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
		ON CONFLICT (user_id, resource_id) DO UPDATE SET
			title = CASE WHEN ? THEN EXCLUDED.title ELSE user_resources.title END,
			mime_type = EXCLUDED.mime_type,
			bytes = EXCLUDED.bytes,
			source = CASE WHEN EXCLUDED.source <> '' THEN EXCLUDED.source ELSE user_resources.source END,
			metadata_json = user_resources.metadata_json || EXCLUDED.metadata_json,
			deleted_at = NULL,
			updated_at = NOW()`
	hasTitle := title != ""
	if !hasTitle {
		title = input.StorageKey
	}
	source := input.Source
	if source == "" {
		source = "upload"
	}
	payload, err := json.Marshal(metadata)
	if err != nil {
		return err
	}
	return tx.Exec(sql,
		input.UserID, input.StorageKey, kind, input.StorageKey, title, input.MimeType, int64(len(input.Content)), source, payload,
		hasTitle,
	).Error
}

func upsertFile(tx *gorm.DB, userID, storageKey, mimeType string, bytes int64, content []byte, jobID string) error {
	return tx.Exec(`
		INSERT INTO user_files (user_id, storage_key, mime_type, bytes, content, job_id, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, NOW())
		ON CONFLICT (user_id, storage_key) DO UPDATE SET
			mime_type = EXCLUDED.mime_type,
			bytes = EXCLUDED.bytes,
			content = EXCLUDED.content,
			job_id = CASE WHEN EXCLUDED.job_id <> '' THEN EXCLUDED.job_id ELSE user_files.job_id END,
			updated_at = NOW()`,
		userID, storageKey, mimeType, bytes, content, jobID,
	).Error
}

// Read 读取文件内容。length 为 0 时读取整个文件。
func (s *StorageService) Read(userID, storageKey string, offset, length int64) (*StoredFile, error) {
	type row struct {
		MimeType string
		Bytes    int64
		Content  []byte
	}
	var result row
	var err error
	if length > 0 {
		// 视频拖动进度只取需要的片段，避免把整个大文件读进内存。
		err = s.db.Model(&model.UserFile{}).
			Select("mime_type, bytes, substring(content from ? for ?) AS content", offset+1, length).
			Where("user_id = ? AND storage_key = ?", userID, storageKey).
			Scan(&result).Error
	} else {
		err = s.db.Model(&model.UserFile{}).
			Select("mime_type, bytes, content").
			Where("user_id = ? AND storage_key = ?", userID, storageKey).
			Scan(&result).Error
	}
	if err != nil {
		return nil, err
	}
	if result.MimeType == "" && result.Bytes == 0 {
		return nil, ErrFileNotFound
	}
	return &StoredFile{MimeType: result.MimeType, Bytes: result.Bytes, Content: result.Content}, nil
}

// ReadAny 按 storage_key 读文件，不限制所属用户。
//
// 只给首页作品展示这类公开资源用：调用方必须先确认该 key 确实被公开内容引用，
// 不能直接暴露成通用读取入口。
func (s *StorageService) ReadAny(storageKey string) (*StoredFile, error) {
	var result struct {
		MimeType string
		Bytes    int64
		Content  []byte
	}
	err := s.db.Model(&model.UserFile{}).
		Select("mime_type, bytes, content").
		Where("storage_key = ?", storageKey).
		Order("updated_at DESC").
		Limit(1).
		Scan(&result).Error
	if err != nil {
		return nil, err
	}
	if result.Content == nil {
		return nil, ErrFileNotFound
	}
	return &StoredFile{MimeType: result.MimeType, Bytes: result.Bytes, Content: result.Content}, nil
}

// Info 只取元信息，用于判断 Range 是否合法。
func (s *StorageService) Info(userID, storageKey string) (*StoredFile, error) {
	type row struct {
		MimeType string
		Bytes    int64
	}
	var result row
	err := s.db.Model(&model.UserFile{}).
		Select("mime_type, bytes").
		Where("user_id = ? AND storage_key = ?", userID, storageKey).
		Scan(&result).Error
	if err != nil {
		return nil, err
	}
	if result.MimeType == "" && result.Bytes == 0 {
		return nil, ErrFileNotFound
	}
	return &StoredFile{MimeType: result.MimeType, Bytes: result.Bytes}, nil
}

// PublicURL 为已存在的文件生成 WebDAV 公开地址。
func (s *StorageService) PublicURL(userID, storageKey string) (string, error) {
	info, err := s.Info(userID, storageKey)
	if err != nil {
		return "", err
	}
	if !isMediaMime(info.MimeType) {
		return "", ErrNotMediaFile
	}
	file, err := s.Read(userID, storageKey, 0, 0)
	if err != nil {
		return "", err
	}
	return s.webdav.UploadOrFail(userID, storageKey, info.MimeType, file.Content)
}

// CleanupInput 指定清理范围。
type CleanupInput struct {
	UserID     string
	StorageKey string
}

// Delete 删除文件与对应的素材记录。
func (s *StorageService) Delete(input CleanupInput) error {
	return s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec(`DELETE FROM user_files WHERE user_id = ? AND storage_key = ?`, input.UserID, input.StorageKey).Error; err != nil {
			return err
		}
		return tx.Exec(`DELETE FROM user_resources WHERE user_id = ? AND resource_id = ?`, input.UserID, input.StorageKey).Error
	})
}

func isMediaMime(mimeType string) bool {
	return strings.HasPrefix(mimeType, "image/") || strings.HasPrefix(mimeType, "video/") || strings.HasPrefix(mimeType, "audio/")
}

func mediaKind(mimeType, storageKey string) string {
	switch {
	case strings.HasPrefix(mimeType, "image/") || strings.HasPrefix(storageKey, "image:"):
		return "image"
	case strings.HasPrefix(mimeType, "video/") || strings.HasPrefix(storageKey, "video:"):
		return "video"
	case strings.HasPrefix(mimeType, "audio/") || strings.HasPrefix(storageKey, "audio:"):
		return "audio"
	}
	return ""
}

// DetectImageMime 根据文件头判断图片类型。
//
// 上传时声明的内容类型不可全信，浏览器对某些扩展名会报 application/octet-stream，
// 这里按魔数纠正，保证 <img> 能正常渲染。
func DetectImageMime(content []byte) string {
	if len(content) >= 8 && content[0] == 0x89 && content[1] == 0x50 && content[2] == 0x4e && content[3] == 0x47 &&
		content[4] == 0x0d && content[5] == 0x0a && content[6] == 0x1a && content[7] == 0x0a {
		return "image/png"
	}
	if len(content) >= 3 && content[0] == 0xff && content[1] == 0xd8 && content[2] == 0xff {
		return "image/jpeg"
	}
	if len(content) >= 6 && content[0] == 0x47 && content[1] == 0x49 && content[2] == 0x46 && content[3] == 0x38 &&
		(content[4] == 0x37 || content[4] == 0x39) && content[5] == 0x61 {
		return "image/gif"
	}
	if len(content) >= 12 && content[0] == 0x52 && content[1] == 0x49 && content[2] == 0x46 && content[3] == 0x46 &&
		content[8] == 0x57 && content[9] == 0x45 && content[10] == 0x42 && content[11] == 0x50 {
		return "image/webp"
	}
	return ""
}

// ResolveImageMime 用嗅探结果覆盖声明值，嗅探不出来时保留声明值。
func ResolveImageMime(content []byte, declared string) string {
	if detected := DetectImageMime(content); detected != "" {
		return detected
	}
	if declared == "image/jpg" {
		return "image/jpeg"
	}
	return declared
}
