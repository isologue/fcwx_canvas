package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/url"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/response"
	"github.com/isologue/fcwx/server/internal/service"
)

// 单次 Range 请求最多返回 4MB，避免视频拖动进度时把整段数据读进内存。
const maxRangeBytes = 4 * 1024 * 1024

type StorageHandler struct {
	service *service.StorageService
	webdav  *service.WebdavService
}

func NewStorageHandler(service *service.StorageService, webdav *service.WebdavService) *StorageHandler {
	return &StorageHandler{service: service, webdav: webdav}
}

// Upload 接收用户上传的原始二进制。
//
// 元信息放在请求头里而不是 multipart，前端可以直接把 File 当 body 发，
// 省掉一次表单编码；大文件也不需要在内存里再拼一份 multipart 边界。
func (h *StorageHandler) Upload(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	storageKey := strings.TrimSpace(c.GetHeader("X-Storage-Key"))
	if storageKey == "" {
		response.Abort(c, 400, 400, "缺少 storageKey")
		return
	}
	content, tooLarge, err := readUploadContent(c.Request.Body, service.MaxUploadBytes)
	if err != nil {
		response.Abort(c, 400, 400, "读取上传内容失败")
		return
	}
	if tooLarge {
		response.Abort(c, 413, 413, "文件超过 500MB 上传限制")
		return
	}
	declared := strings.TrimSpace(c.GetHeader("X-Storage-Mime-Type"))
	if declared == "" {
		declared = "application/octet-stream"
	}
	mimeType := service.ResolveImageMime(content, declared)
	source := strings.TrimSpace(c.GetHeader("X-Resource-Source"))
	if source == "" {
		source = "upload"
	}

	// 参考图类来源限制单张 15MB；其他类型（如画布视频）走通用 500MB 上限。
	if strings.HasPrefix(mimeType, "image/") && isReferenceUploadSource(source) && len(content) > service.MaxReferenceImageBytes {
		response.Abort(c, 413, 413, "参考图超过单张 15MB 限制")
		return
	}

	originalMimeType := mimeType
	isVideo := strings.HasPrefix(originalMimeType, "video/")
	metadata := decodeMetadataHeader(c.GetHeader("X-Resource-Metadata"))
	metadata["mimeType"] = mimeType
	videoCodec := ""
	videoTranscoded := false
	videoUnsupported := false
	originalStorageKey := ""
	originalBytes := 0

	// iPhone 等设备默认上传 HEVC/H.265 MP4，Chrome 只能播音频、画面黑屏。
	// 上传时统一探测：H.264/AAC MP4 原样保存；其他视频转成 H.264/AAC 预览，
	// 原始文件单独保存在 user_files 的 original:<key> 里，下载时仍可取回。
	if isVideo {
		normalized := service.NormalizeVideoForUpload(c.Request.Context(), content, mimeType)
		videoCodec = normalized.Codec
		videoTranscoded = normalized.Transcoded
		videoUnsupported = normalized.Unsupported
		if normalized.Transcoded {
			originalStorageKey = "original:" + storageKey
			if err := h.service.SaveAuxFile(session.ID, originalStorageKey, originalMimeType, content); err != nil {
				log.Printf("保存视频原文件失败 user=%s key=%s: %v", session.ID, storageKey, err)
				originalStorageKey = ""
			} else {
				originalBytes = len(content)
			}
			content = normalized.Content
			mimeType = normalized.MimeType
		} else if normalized.TranscodeError != "" {
			log.Printf("视频转码失败，保留原文件 user=%s key=%s mime=%s: %s", session.ID, storageKey, originalMimeType, normalized.TranscodeError)
		}
		metadata["mimeType"] = mimeType
		if videoCodec != "" {
			metadata["videoCodec"] = videoCodec
			metadata["sourceVideoCodec"] = normalized.SourceCodec
		}
		if videoTranscoded {
			metadata["transcoded"] = true
			if originalStorageKey != "" {
				metadata["originalStorageKey"] = originalStorageKey
				metadata["originalBytes"] = originalBytes
				metadata["originalMimeType"] = originalMimeType
			}
		}
		if videoUnsupported {
			metadata["videoUnsupported"] = true
		}
	}
	url, err := h.service.Save(service.SaveInput{
		UserID:     session.ID,
		StorageKey: storageKey,
		MimeType:   mimeType,
		Title:      decodeHeader(c.GetHeader("X-Resource-Title")),
		Source:     source,
		Metadata:   metadata,
		Content:    content,
	})
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	if isVideo {
		payload := gin.H{
			"bytes":            len(content),
			"mimeType":         mimeType,
			"videoCodec":       videoCodec,
			"transcoded":       videoTranscoded,
			"videoUnsupported": videoUnsupported,
		}
		if url != "" {
			payload["url"] = url
		}
		if originalStorageKey != "" {
			payload["originalStorageKey"] = originalStorageKey
			payload["originalBytes"] = originalBytes
			payload["originalMimeType"] = originalMimeType
		}
		response.OK(c, payload)
		return
	}
	if url == "" {
		response.OK(c, nil)
		return
	}
	response.OK(c, gin.H{"url": url})
}

// readUploadContent 读取上传正文；多读 1 字节判断是否超过上限，避免 LimitReader
// 读满后被截断的内容被当成完整文件保存（大视频曾被 15MB 参考图上限截断）。
func readUploadContent(body io.Reader, limit int64) ([]byte, bool, error) {
	content, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil {
		return nil, false, err
	}
	if int64(len(content)) > limit {
		return nil, true, nil
	}
	return content, false, nil
}

// Read 输出文件内容，支持 Range 以让视频可以拖动进度。
func (h *StorageHandler) Read(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		c.String(401, "Unauthorized")
		return
	}
	storageKey := c.Param("key")

	// preview=1 用于列表缩略图。Go 侧不做真实缩放，直接返回原图，
	// 但给更长的私有缓存时间，避免列表滚动时反复拉取大文件。
	if c.Query("preview") == "1" {
		file, err := h.service.Read(session.ID, storageKey, 0, 0)
		if err != nil {
			h.writeReadError(c, err)
			return
		}
		mimeType := service.ResolveImageMime(file.Content, file.MimeType)
		c.Header("Content-Type", mimeType)
		c.Header("Cache-Control", "private, max-age=86400, stale-while-revalidate=604800")
		c.Header("Vary", "cookie")
		c.Data(200, mimeType, file.Content)
		return
	}

	rangeHeader := strings.TrimSpace(c.GetHeader("Range"))
	if rangeHeader == "" {
		file, err := h.service.Read(session.ID, storageKey, 0, 0)
		if err != nil {
			h.writeReadError(c, err)
			return
		}
		mimeType := service.ResolveImageMime(file.Content, file.MimeType)
		c.Header("Content-Type", mimeType)
		c.Header("Accept-Ranges", "bytes")
		c.Header("Cache-Control", "private, max-age=3600")
		c.Header("Vary", "cookie")
		c.Data(200, mimeType, file.Content)
		return
	}

	info, err := h.service.Info(session.ID, storageKey)
	if err != nil {
		h.writeReadError(c, err)
		return
	}
	start, end, ok := parseRange(rangeHeader, info.Bytes)
	if !ok {
		c.Header("Content-Range", "bytes */"+strconv.FormatInt(info.Bytes, 10))
		c.Header("Accept-Ranges", "bytes")
		c.Status(416)
		return
	}
	content, err := h.service.Read(session.ID, storageKey, start, end-start+1)
	if err != nil {
		h.writeReadError(c, err)
		return
	}
	// 用首段数据补判类型：客户端可能是从中间开始请求的，拿不到文件头。
	mimeType := service.ResolveImageMime(content.Content, info.MimeType)
	c.Header("Content-Type", mimeType)
	c.Header("Accept-Ranges", "bytes")
	c.Header("Content-Range", "bytes "+strconv.FormatInt(start, 10)+"-"+strconv.FormatInt(end, 10)+"/"+strconv.FormatInt(info.Bytes, 10))
	c.Header("Cache-Control", "private, max-age=3600")
	c.Header("Vary", "cookie")
	c.Data(206, mimeType, content.Content)
}

func (h *StorageHandler) writeReadError(c *gin.Context, err error) {
	if errors.Is(err, service.ErrFileNotFound) {
		c.String(404, "Not Found")
		return
	}
	response.Fail(c, 500, err.Error())
}

// PublicURL 为已保存的文件生成 WebDAV 公开地址。
func (h *StorageHandler) PublicURL(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		StorageKey string `json:"storageKey"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	if strings.TrimSpace(input.StorageKey) == "" {
		response.Abort(c, 400, 400, "缺少 storageKey")
		return
	}
	url, err := h.service.PublicURL(session.ID, strings.TrimSpace(input.StorageKey))
	if err != nil {
		switch {
		case errors.Is(err, service.ErrFileNotFound):
			response.Abort(c, 404, 404, "参考素材不存在")
		case errors.Is(err, service.ErrNotMediaFile):
			response.Abort(c, 422, 422, "该资源不是图片、视频或音频")
		case errors.Is(err, service.ErrWebdavNotConfigured):
			response.Abort(c, 409, 409, "管理员尚未启用 WebDAV 媒体存储")
		default:
			response.Abort(c, 502, 502, err.Error())
		}
		return
	}
	response.OK(c, gin.H{"url": url})
}

// WebdavTest 用请求体里的配置测试连通性。
//
// 前端是「填完表单先测一下再保存」，所以这里必须用传进来的配置，
// 不能读库里已保存的那份，否则测的永远是旧设置。
func (h *StorageHandler) WebdavTest(c *gin.Context) {
	var cfg service.WebdavConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	if err := h.webdav.TestWithConfig(cfg); err != nil {
		response.Fail(c, 502, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}

// WebdavStatus 返回是否已启用 WebDAV，前端据此决定要不要显示公开地址按钮。
func (h *StorageHandler) WebdavStatus(c *gin.Context) {
	enabled, err := h.webdav.Enabled()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"enabled": enabled})
}

// AdminReadFile 让管理员读取任意用户的媒体文件。
//
// 调用日志里的图片/视频预览需要跨用户读取，普通用户的文件接口只允许读自己的，
// 因此单独开一个受管理员权限保护的端点。
func (h *StorageHandler) AdminReadFile(c *gin.Context) {
	userID := strings.TrimSpace(c.Query("userId"))
	key := strings.TrimSpace(c.Query("key"))
	if userID == "" || key == "" {
		c.String(400, "Bad Request")
		return
	}
	file, err := h.service.Read(userID, key, 0, 0)
	if err != nil {
		if errors.Is(err, service.ErrFileNotFound) {
			c.String(404, "Not Found")
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	mimeType := service.ResolveImageMime(file.Content, file.MimeType)
	c.Header("Content-Type", mimeType)
	c.Header("Cache-Control", "private, no-store")
	c.Data(200, mimeType, file.Content)
}

func isReferenceUploadSource(source string) bool {
	switch source {
	case "reference-upload", "canvas-upload", "asset-upload":
		return true
	}
	return false
}

// parseRange 解析单段 Range 请求头，返回闭区间 [start, end]。
//
// 不支持多段 Range（返回 false 让调用方回 416），因为前端只需要单段拖动。
func parseRange(header string, total int64) (int64, int64, bool) {
	normalized := strings.ToLower(strings.TrimSpace(header))
	if total <= 0 || !strings.HasPrefix(normalized, "bytes=") || strings.Contains(normalized, ",") {
		return 0, 0, false
	}
	parts := strings.SplitN(strings.TrimPrefix(normalized, "bytes="), "-", 2)
	if len(parts) != 2 {
		return 0, 0, false
	}
	startText := strings.TrimSpace(parts[0])
	endText := strings.TrimSpace(parts[1])

	if startText == "" {
		// "bytes=-500" 表示最后 500 字节。
		suffix, err := strconv.ParseInt(endText, 10, 64)
		if err != nil || suffix <= 0 {
			return 0, 0, false
		}
		start := total - suffix
		if start < 0 {
			start = 0
		}
		return start, total - 1, true
	}

	start, err := strconv.ParseInt(startText, 10, 64)
	if err != nil || start < 0 || start >= total {
		return 0, 0, false
	}
	end := total - 1
	if endText != "" {
		parsed, err := strconv.ParseInt(endText, 10, 64)
		if err != nil || parsed < start {
			return 0, 0, false
		}
		end = parsed
	}
	// 未指定结束位置时限一段，避免一次拉走整个大文件。
	if endText == "" && end-start+1 > maxRangeBytes {
		end = start + maxRangeBytes - 1
	}
	if end >= total {
		end = total - 1
	}
	return start, end, true
}

func decodeHeader(value string) string {
	if value == "" {
		return ""
	}
	if decoded, err := url.QueryUnescape(value); err == nil {
		return decoded
	}
	return value
}

// decodeMetadataHeader 解析 X-Resource-Metadata，格式非法时按空对象处理，
// 不让一个坏掉的元信息头把整次上传打回。
func decodeMetadataHeader(value string) map[string]any {
	decoded := decodeHeader(value)
	if decoded == "" {
		return map[string]any{}
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(decoded), &parsed); err != nil || parsed == nil {
		return map[string]any{}
	}
	return parsed
}

// WebdavSync 把已有媒体文件全量同步到 WebDAV。
func (h *StorageHandler) WebdavSync(c *gin.Context) {
	var patch service.WebdavConfig
	if err := c.ShouldBindJSON(&patch); err != nil {
		// 允许空 body：沿用已保存配置直接同步。
		patch = service.WebdavConfig{}
	}
	count, err := h.webdav.SyncAll(patch)
	if err != nil {
		response.Abort(c, 400, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"count": count, "message": fmt.Sprintf("已同步 %d 个媒体文件", count)})
}
