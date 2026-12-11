package service

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"log"
	// 注册解码器，供 image.DecodeConfig 识别格式并读取尺寸。
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"net/url"
	"path"
	"strings"

	"gorm.io/gorm"
)

// ImportService 把远端媒体转存到本站存储。
//
// 浏览器直接下载外部资源会受 CORS 限制，因此由服务端代取并落库，
// 之后的展示、扣费与清理都在站内完成。
type ImportService struct {
	db         *gorm.DB
	storage    *StorageService
	downloader *RemoteDownloadService
	webdav     *WebdavService
}

func NewImportService(db *gorm.DB, storage *StorageService, downloader *RemoteDownloadService, webdav *WebdavService) *ImportService {
	return &ImportService{db: db, storage: storage, downloader: downloader, webdav: webdav}
}

// ImportInput 是转存入参。
type ImportInput struct {
	UserID string
	// JobID 非空表示这次转存属于某个生成任务，写进 user_files 供重启反查。
	JobID    string
	URL      string
	Title    string
	Source   string
	Metadata map[string]any
	Kind     string // image / video / audio
	// StorageKey 允许调用方指定存储键（用于补转存，重复执行不会产生多份文件）。
	StorageKey string
}

// ImportResult 是转存结果，字段与前端既有契约一致。
type ImportResult struct {
	StorageKey string `json:"storageKey"`
	Bytes      int64  `json:"bytes"`
	MimeType   string `json:"mimeType"`
	Width      int    `json:"width,omitempty"`
	Height     int    `json:"height,omitempty"`
	URL        string `json:"url,omitempty"`
}

// Import 下载远端媒体并保存为当前用户的资源。
// ctx 用于取消/超时：生成任务的转存必须能被任务取消中断，不能脱离任务生命周期自己跑完。
func (s *ImportService) Import(ctx context.Context, input ImportInput) (*ImportResult, error) {
	target, ok := ParseRemoteMediaURL(strings.TrimSpace(input.URL))
	if !ok {
		return nil, newRemoteMediaError(fmt.Sprintf("%s URL 格式错误", remoteMediaLabel(input.Kind)), 400)
	}

	media, err := s.downloader.Download(ctx, target, input.Kind)
	if err != nil {
		return nil, err
	}

	mimeType, width, height, err := resolveImportedMedia(input.Kind, media, target)
	if err != nil {
		return nil, err
	}

	title := strings.TrimSpace(input.Title)
	if len([]rune(title)) > 200 {
		title = string([]rune(title)[:200])
	}
	source := strings.TrimSpace(input.Source)
	if source == "" {
		source = "generated"
	}
	if len([]rune(source)) > 64 {
		source = string([]rune(source)[:64])
	}

	storageKey := strings.TrimSpace(input.StorageKey)
	if !validCustomStorageKey(storageKey, input.Kind) {
		storageKey = input.Kind + ":" + newID()
	}
	metadata := make(map[string]any, len(input.Metadata)+6)
	for key, value := range input.Metadata {
		metadata[key] = value
	}
	metadata["transfer"] = "server"
	metadata["originUrl"] = media.FinalURL.String()
	metadata["mimeType"] = mimeType
	metadata["bytes"] = len(media.Content)
	if width > 0 {
		metadata["width"] = width
		metadata["height"] = height
	}

	// 保存前先确认任务没被取消：下载可能耗时很久，取消可能恰好发生在这里。
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	publicURL, err := s.storage.Save(SaveInput{
		UserID:     input.UserID,
		StorageKey: storageKey,
		JobID:      input.JobID,
		MimeType:   mimeType,
		Title:      title,
		Source:     source,
		Metadata:   metadata,
		Content:    media.Content,
	})
	if err != nil {
		return nil, err
	}
	// 保存过程不接收 ctx（DB 事务一旦提交就生效），因此保存完还要再确认一次：
	// 若取消在这期间胜出，必须把刚写进 user_files / user_resources 的产物删掉，
	// 否则会出现「任务已取消、点数已退，但素材库还能拿到这份产物」。
	if err := ctx.Err(); err != nil {
		// 走到这里说明 Save 已经提交过：清理必须成功，否则用户能从素材库
		// 拿到一份已经退款的产物。
		if cleanupErr := s.storage.Delete(CleanupInput{UserID: input.UserID, StorageKey: storageKey}); cleanupErr != nil {
			log.Printf("清理已保存的生成产物失败 user=%s key=%s: %v", input.UserID, storageKey, cleanupErr)
			return nil, fmt.Errorf("任务已取消，但清理已保存产物失败: %w", cleanupErr)
		}
		log.Printf("任务取消胜出，已清理已保存产物 user=%s key=%s", input.UserID, storageKey)
		return nil, err
	}

	return &ImportResult{
		StorageKey: storageKey,
		Bytes:      int64(len(media.Content)),
		MimeType:   mimeType,
		Width:      width,
		Height:     height,
		URL:        publicURL,
	}, nil
}

// validCustomStorageKey 只接受「kind:字符」形式，避免调用方覆盖别的资源。
func validCustomStorageKey(key, kind string) bool {
	prefix := kind + ":"
	if !strings.HasPrefix(key, prefix) || len(key) > 128 || len(key) == len(prefix) {
		return false
	}
	for _, r := range key[len(prefix):] {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '_', r == '-':
		default:
			return false
		}
	}
	return true
}

// resolveImportedMedia 推断类型；图片顺带读出宽高供前端布局。
func resolveImportedMedia(kind string, media *RemoteMedia, target *url.URL) (string, int, int, error) {
	label := remoteMediaLabel(kind)
	switch kind {
	case "image":
		mimeType := ResolveImageMime(media.Content, media.ContentType)
		if !strings.HasPrefix(mimeType, "image/") {
			// 魔数嗅探不出来时再看上报的类型，仍不是图片就拒绝。
			if !strings.HasPrefix(media.ContentType, "image/") {
				return "", 0, 0, newRemoteMediaError("上游响应不是支持的图片文件", 422)
			}
			mimeType = media.ContentType
		}
		width, height := imageSize(media.Content)
		return mimeType, width, height, nil

	case "video":
		mimeType := resolveMediaMime(media.ContentType, target, "video",
			map[string]string{"mp4": "video/mp4", "m4v": "video/mp4", "webm": "video/webm",
				"mov": "video/quicktime", "avi": "video/x-msvideo", "mpeg": "video/mpeg", "mpg": "video/mpeg"})
		if mimeType == "" {
			return "", 0, 0, newRemoteMediaError("上游响应不是支持的视频文件", 422)
		}
		return mimeType, 0, 0, nil

	case "audio":
		mimeType := resolveMediaMime(media.ContentType, target, "audio",
			map[string]string{"mp3": "audio/mpeg", "wav": "audio/wav", "ogg": "audio/ogg",
				"m4a": "audio/mp4", "aac": "audio/aac", "flac": "audio/flac"})
		if mimeType == "" {
			return "", 0, 0, newRemoteMediaError("上游响应不是支持的音频文件", 422)
		}
		return mimeType, 0, 0, nil

	case "file":
		// 可编辑文件（PPT / PSD / SVG 等）类型很多，按响应头或扩展名推断即可，
		// 推不出来时退回通用二进制类型，不因为认不出类型就丢弃用户已付费的结果。
		mimeType := ""
		if strings.Contains(media.ContentType, "/") {
			mimeType = media.ContentType
		}
		if mimeType == "" {
			extension := strings.ToLower(strings.TrimPrefix(path.Ext(target.Path), "."))
			mimeType = fileMimeByExtension[extension]
		}
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		return mimeType, 0, 0, nil
	}
	return "", 0, 0, newRemoteMediaError(`不支持转存`+label, 400)
}

// fileMimeByExtension 是可编辑文件常见扩展名到 MIME 的映射。
var fileMimeByExtension = map[string]string{
	"pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	"ppt":  "application/vnd.ms-powerpoint",
	"psd":  "image/vnd.adobe.photoshop",
	"svg":  "image/svg+xml",
	"pdf":  "application/pdf",
	"zip":  "application/zip",
	"docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	"xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}

// resolveMediaMime 优先用响应头，其次按地址扩展名判断。
func resolveMediaMime(contentType string, target *url.URL, prefix string, extensions map[string]string) string {
	if strings.HasPrefix(contentType, prefix+"/") {
		return contentType
	}
	extension := strings.ToLower(strings.TrimPrefix(path.Ext(target.Path), "."))
	if mimeType, ok := extensions[extension]; ok {
		return mimeType
	}
	return ""
}

// imageSize 读取图片宽高，失败时返回 0（前端会退回默认尺寸）。
func imageSize(content []byte) (int, int) {
	config, _, err := image.DecodeConfig(bytes.NewReader(content))
	if err != nil {
		return 0, 0
	}
	return config.Width, config.Height
}

// ErrImportUnsupported 表示该资源类型不做转存。
var ErrImportUnsupported = errors.New("不支持转存该资源类型")
