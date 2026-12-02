package service

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"gorm.io/gorm"
)

var ErrWebdavNotConfigured = errors.New("管理员尚未启用 WebDAV 媒体存储")

// WebdavConfig 对应 shared_configs.webdav_json 的结构。
type WebdavConfig struct {
	Enabled                  bool   `json:"enabled"`
	UploadGeneratedResources bool   `json:"uploadGeneratedResources"`
	StorageMode              string `json:"storageMode"`
	URL                      string `json:"url"`
	Username                 string `json:"username"`
	Password                 string `json:"password"`
	Directory                string `json:"directory"`
	PublicURLPrefix          string `json:"publicUrlPrefix"`
}

// WebdavService 负责把用户文件推到 WebDAV 并返回可公开访问的地址。
type WebdavService struct {
	db     *gorm.DB
	client *http.Client
}

func NewWebdavService(db *gorm.DB) *WebdavService {
	// WebDAV 上传大文件较慢，给足超时；连接本身用默认传输。
	return &WebdavService{db: db, client: &http.Client{Timeout: 5 * time.Minute}}
}

// Config 读取全局 WebDAV 配置。表里没有配置时返回零值（视作未启用）。
func (s *WebdavService) Config() (WebdavConfig, error) {
	var raw string
	err := s.db.Raw(`SELECT webdav_json::text FROM shared_configs WHERE config_key = 'global' LIMIT 1`).Scan(&raw).Error
	if err != nil {
		return WebdavConfig{}, err
	}
	var cfg WebdavConfig
	if strings.TrimSpace(raw) == "" || raw == "{}" {
		return cfg, nil
	}
	if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
		return WebdavConfig{}, fmt.Errorf("解析 WebDAV 配置失败: %w", err)
	}
	return cfg, nil
}

// enabled 判断能否真正上传：启用且不是纯本地模式。
func (cfg WebdavConfig) enabled() bool {
	return cfg.Enabled && cfg.StorageMode != "local"
}

// shouldUpload 判断某个来源的文件是否需要同步到 WebDAV。
//
// 生成类资源默认不推：它们数量大、可重新生成，只把用户主动上传的素材镜像出去。
// 需要连生成结果一起同步时，管理员打开 uploadGeneratedResources。
func (cfg WebdavConfig) shouldUpload(source string) bool {
	if !cfg.enabled() {
		return false
	}
	if cfg.UploadGeneratedResources {
		return true
	}
	// 只排除 "generated" 与 "generated-xxx"，"generatedFoo" 仍视为普通来源。
	if source == "generated" {
		return false
	}
	return !strings.HasPrefix(source, "generated-")
}

// SyncAll 把已有媒体文件全量推到 WebDAV，返回同步数量。
func (s *WebdavService) SyncAll(patch WebdavConfig) (int, error) {
	current, err := s.Config()
	if err != nil {
		return 0, err
	}
	// patch 里为空的字段沿用已保存的配置，避免前端只传了改动项。
	merged := current
	if patch.Enabled {
		merged.Enabled = true
	} else if patch.StorageMode != "" || patch.URL != "" {
		merged.Enabled = patch.Enabled
	}
	if patch.StorageMode != "" {
		merged.StorageMode = patch.StorageMode
	}
	if patch.URL != "" {
		merged.URL = patch.URL
	}
	if patch.Username != "" {
		merged.Username = patch.Username
	}
	if patch.Password != "" {
		merged.Password = patch.Password
	}
	if patch.Directory != "" {
		merged.Directory = patch.Directory
	}
	if patch.PublicURLPrefix != "" {
		merged.PublicURLPrefix = patch.PublicURLPrefix
	}
	merged.UploadGeneratedResources = patch.UploadGeneratedResources

	if !merged.enabled() {
		return 0, errors.New("请先启用 WebDAV 媒体存储")
	}

	type mediaFile struct {
		UserID     string
		StorageKey string
		MimeType   string
		Content    []byte
		Source     string
	}
	var files []mediaFile
	// 只同步有对应资源记录、且未被删除的媒体文件；预览缓存不推。
	err = s.db.Raw(`
		SELECT f.user_id, f.storage_key, f.mime_type, f.content, r.source
		FROM user_files f
		JOIN user_resources r ON r.user_id = f.user_id AND r.storage_key = f.storage_key
		WHERE f.storage_key NOT LIKE 'preview:%'
		  AND r.kind IN ('image', 'video', 'audio')
		  AND r.deleted_at IS NULL`).Scan(&files).Error
	if err != nil {
		return 0, err
	}

	count := 0
	for _, file := range files {
		if !merged.shouldUpload(file.Source) {
			continue
		}
		if _, err := s.uploadWithConfig(merged, file.UserID, file.StorageKey, file.MimeType, file.Content); err != nil {
			return count, err
		}
		count++
	}
	return count, nil
}

// Enabled 供 handler 判断是否已配置，避免无效上传。
func (s *WebdavService) Enabled() (bool, error) {
	cfg, err := s.Config()
	if err != nil {
		return false, err
	}
	return cfg.enabled(), nil
}

// Upload 把文件写到 WebDAV，返回公开访问地址。
//
// 生成类资源是否上传由 uploadGeneratedResources 控制：管理员可以只把
// 用户手动上传的素材推上去，生成结果仍留在库里，避免占用外部存储。
func (s *WebdavService) Upload(userID, storageKey, mimeType, source string, content []byte) (string, error) {
	cfg, err := s.Config()
	if err != nil {
		return "", err
	}
	if !cfg.shouldUpload(source) {
		return "", nil
	}
	return s.uploadWithConfig(cfg, userID, storageKey, mimeType, content)
}

// UploadOrFail 与 Upload 相同，但未配置时返回可读错误，用于"显式请求公开地址"的场景。
func (s *WebdavService) UploadOrFail(userID, storageKey, mimeType string, content []byte) (string, error) {
	cfg, err := s.Config()
	if err != nil {
		return "", err
	}
	if !cfg.enabled() {
		return "", ErrWebdavNotConfigured
	}
	return s.uploadWithConfig(cfg, userID, storageKey, mimeType, content)
}

func (s *WebdavService) uploadWithConfig(cfg WebdavConfig, userID, storageKey, mimeType string, content []byte) (string, error) {
	base, err := validateURL(cfg.URL, "WebDAV URL")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(cfg.Username) == "" {
		return "", errors.New("请填写 WebDAV 用户名")
	}
	if strings.TrimSpace(cfg.Password) == "" {
		return "", errors.New("请填写 WebDAV 密码")
	}
	publicPrefix, err := validateURL(cfg.PublicURLPrefix, "公开访问前缀")
	if err != nil {
		return "", err
	}

	directory := pathSegments(cfg.Directory)
	relPath := safeSegment(userID) + "/" + safeSegment(storageKey) + "." + extensionForMime(mimeType)
	auth := basicAuth(cfg.Username, cfg.Password)

	// 逐级创建目录，已存在时 MKCOL 会返回 405，视为正常。
	allSegments := append(append([]string{}, directory...), strings.Split(relPath, "/")[:1]...)
	for i := range allSegments {
		target := joinURL(base, allSegments[:i+1])
		status, err := s.request("MKCOL", target, auth, nil, "", "")
		if err != nil {
			return "", err
		}
		if status != 200 && status != 201 && status != 204 && status != 301 && status != 302 && status != 405 {
			return "", fmt.Errorf("创建 WebDAV 目录失败（HTTP %d）", status)
		}
	}

	putTarget := joinURL(base, append(append([]string{}, directory...), strings.Split(relPath, "/")...))
	status, err := s.request(http.MethodPut, putTarget, auth, content, mimeType, "")
	if err != nil {
		return "", err
	}
	if status < 200 || status >= 300 {
		return "", fmt.Errorf("WebDAV 媒体上传失败（HTTP %d）", status)
	}

	/*
	 * 公开地址前缀指的是「与 directory 对应的公开地址」，不是 DAV 根目录：
	 * 例如 DAV 目录 chatgpt2api/images 对应的公开地址是 https://host/images。
	 * 因此这里只拼相对目录的路径，不能再把 directory 加一遍，否则会变成
	 * /images/chatgpt2api/images/... 这种 404 地址。
	 */
	return strings.TrimRight(publicPrefix, "/") + "/" + encodeSegments(strings.Split(relPath, "/")), nil
}

// Test 用已保存的配置验证连通性。
func (s *WebdavService) Test() error {
	cfg, err := s.Config()
	if err != nil {
		return err
	}
	return s.TestWithConfig(cfg)
}

// TestWithConfig 用传入的配置验证连通性，供「先测再保存」的表单使用。
func (s *WebdavService) TestWithConfig(cfg WebdavConfig) error {
	base, err := validateURL(cfg.URL, "WebDAV URL")
	if err != nil {
		return err
	}
	if strings.TrimSpace(cfg.Username) == "" {
		return errors.New("请填写 WebDAV 用户名")
	}
	if strings.TrimSpace(cfg.Password) == "" {
		return errors.New("请填写 WebDAV 密码")
	}
	directory := pathSegments(cfg.Directory)
	target := joinURL(base, directory)
	status, err := s.request("PROPFIND", target, basicAuth(cfg.Username, cfg.Password), nil, "", "0")
	if err != nil {
		return err
	}
	// PROPFIND 正常返回 207 Multi-Status，部分实现会回 200，两者都算连通。
	if status != 207 && (status < 200 || status >= 300) {
		return fmt.Errorf("WebDAV 连接测试失败（HTTP %d）", status)
	}
	return nil
}

// request 发起一次 WebDAV 请求并返回状态码，响应体直接丢弃。
func (s *WebdavService) request(method, target, authorization string, body []byte, contentType, depth string) (int, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, target, reader)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", authorization)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if depth != "" {
		req.Header.Set("Depth", depth)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, fmt.Errorf("WebDAV 请求失败: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode, nil
}

func basicAuth(username, password string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+password))
}

func validateURL(raw, label string) (string, error) {
	text := strings.TrimSpace(raw)
	if text == "" {
		return "", fmt.Errorf("请填写%s", label)
	}
	parsed, err := url.Parse(text)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", fmt.Errorf("%s格式错误", label)
	}
	return strings.TrimRight(parsed.String(), "/"), nil
}

func pathSegments(path string) []string {
	out := make([]string, 0, 4)
	for _, segment := range strings.Split(path, "/") {
		segment = strings.TrimSpace(segment)
		if segment == "" || segment == "." || segment == ".." {
			continue
		}
		out = append(out, segment)
	}
	return out
}

func joinURL(base string, segments []string) string {
	if len(segments) == 0 {
		return base
	}
	return strings.TrimRight(base, "/") + "/" + encodeSegments(segments)
}

func encodeSegments(segments []string) string {
	encoded := make([]string, 0, len(segments))
	for _, segment := range segments {
		encoded = append(encoded, url.PathEscape(segment))
	}
	return strings.Join(encoded, "/")
}

// safeSegment 过滤掉文件名里可能破坏路径的字符。
func safeSegment(value string) string {
	cleaned := strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
			return r
		case r == '.' || r == '_' || r == '-':
			return r
		default:
			return '-'
		}
	}, value)
	cleaned = strings.Trim(cleaned, "-")
	if cleaned == "" {
		return "file"
	}
	return cleaned
}

func extensionForMime(mimeType string) string {
	switch mimeType {
	case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
		return "pptx"
	case "image/vnd.adobe.photoshop":
		return "psd"
	case "image/svg+xml":
		return "svg"
	case "application/zip":
		return "zip"
	case "image/jpeg":
		return "jpg"
	case "image/webp":
		return "webp"
	case "image/gif":
		return "gif"
	case "image/avif":
		return "avif"
	case "video/mp4", "video/x-m4v":
		return "mp4"
	case "video/webm":
		return "webm"
	case "video/quicktime":
		return "mov"
	case "video/x-msvideo":
		return "avi"
	case "video/mpeg":
		return "mpeg"
	case "audio/mpeg":
		return "mp3"
	case "audio/wav", "audio/x-wav":
		return "wav"
	case "audio/ogg":
		return "ogg"
	case "audio/mp4", "audio/x-m4a":
		return "m4a"
	case "audio/aac":
		return "aac"
	case "audio/flac":
		return "flac"
	}
	return "png"
}
