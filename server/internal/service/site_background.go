package service

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"regexp"

	_ "golang.org/x/image/webp"
	"gorm.io/gorm"
)

const MaxSiteBackgroundBytes = 8 * 1024 * 1024
const siteBackgroundPrefix = "site-background:"

var siteBackgroundDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

type siteBackground struct {
	MIME    string `json:"mime"`
	Digest  string `json:"digest"`
	Content []byte `json:"content"`
}

func validateSiteBackground(content []byte) (siteBackground, error) {
	if len(content) == 0 || len(content) > MaxSiteBackgroundBytes {
		return siteBackground{}, errors.New("背景图片大小不能超过 8 MB")
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(content))
	if err != nil {
		return siteBackground{}, errors.New("无法识别图片，请上传 PNG、JPEG 或 WebP")
	}
	mime := map[string]string{"png": "image/png", "jpeg": "image/jpeg", "webp": "image/webp"}[format]
	if mime == "" {
		return siteBackground{}, errors.New("仅支持 PNG、JPEG 或 WebP")
	}
	if config.Width < 1 || config.Height < 1 || config.Width > 8192 || config.Height > 8192 || int64(config.Width)*int64(config.Height) > 20_000_000 {
		return siteBackground{}, errors.New("背景分辨率过大（最大 2000 万像素）")
	}
	if _, _, err := image.Decode(bytes.NewReader(content)); err != nil {
		return siteBackground{}, errors.New("背景图片损坏或无法解码")
	}
	digest := sha256.Sum256(content)
	return siteBackground{MIME: mime, Digest: hex.EncodeToString(digest[:]), Content: content}, nil
}

// 站点背景是独立站点配置，不属于用户资产。每主题一行，替换覆盖该行，不积累旧图片文件。
// 公开列表和 SSR 只读取 digest，不传输大图字节。
func backgroundURLs(digests map[string]string) map[string]string {
	result := map[string]string{}
	for id, digest := range digests {
		if validSiteTheme(id) && siteBackgroundDigest.MatchString(digest) {
			result[id] = fmt.Sprintf("/go-api/site/background/%s/%s", id, digest)
		}
	}
	return result
}

func (s *SiteService) WriteBackground(themeID string, content []byte) (SiteSettings, error) {
	if !validSiteTheme(themeID) {
		return SiteSettings{}, errors.New("未知的站点主题")
	}
	background, err := validateSiteBackground(content)
	if err != nil {
		return SiteSettings{}, err
	}
	payload, err := json.Marshal(background)
	if err != nil {
		return SiteSettings{}, err
	}
	index, err := json.Marshal(map[string]map[string]string{"backgroundDigests": {themeID: background.Digest}})
	if err != nil {
		return SiteSettings{}, err
	}
	// Bytes and the lightweight index commit together. Concurrent updates to another theme, Logo or themeId are merged by PostgreSQL.
	if err := s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec(`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at) VALUES (?, ?::jsonb, '{}'::jsonb, NOW()) ON CONFLICT (config_key) DO UPDATE SET config_json = (CASE WHEN jsonb_typeof(shared_configs.config_json)='object' THEN shared_configs.config_json ELSE '{}'::jsonb END) || jsonb_build_object('backgroundDigests', (CASE WHEN jsonb_typeof(shared_configs.config_json->'backgroundDigests')='object' THEN shared_configs.config_json->'backgroundDigests' ELSE '{}'::jsonb END) || (EXCLUDED.config_json->'backgroundDigests')), updated_at=NOW()`, siteConfigKey, string(index)).Error; err != nil {
			return err
		}
		return tx.Exec(`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at) VALUES (?, ?::jsonb, '{}'::jsonb, NOW()) ON CONFLICT (config_key) DO UPDATE SET config_json=EXCLUDED.config_json, updated_at=NOW()`, siteBackgroundPrefix+themeID, string(payload)).Error
	}); err != nil {
		return SiteSettings{}, err
	}
	return s.Read()
}

func (s *SiteService) DeleteBackground(themeID string) (SiteSettings, error) {
	if !validSiteTheme(themeID) {
		return SiteSettings{}, errors.New("未知的站点主题")
	}
	if err := s.db.Transaction(func(tx *gorm.DB) error {
		// Lock the site index first, in the same order as upload; even a first upload racing a removal remains consistent.
		if err := tx.Exec(`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at) VALUES (?, '{}'::jsonb, '{}'::jsonb, NOW()) ON CONFLICT (config_key) DO NOTHING`, siteConfigKey).Error; err != nil {
			return err
		}
		if err := tx.Exec(`UPDATE shared_configs SET config_json=(CASE WHEN jsonb_typeof(config_json)='object' THEN config_json ELSE '{}'::jsonb END) || jsonb_build_object('backgroundDigests', (CASE WHEN jsonb_typeof(config_json->'backgroundDigests')='object' THEN config_json->'backgroundDigests' ELSE '{}'::jsonb END) - ?::text), updated_at=NOW() WHERE config_key=?`, themeID, siteConfigKey).Error; err != nil {
			return err
		}
		return tx.Exec(`DELETE FROM shared_configs WHERE config_key = ?`, siteBackgroundPrefix+themeID).Error
	}); err != nil {
		return SiteSettings{}, err
	}
	return s.Read()
}

func (s *SiteService) Background(themeID, digest string) (*StoredFile, error) {
	if !validSiteTheme(themeID) || !siteBackgroundDigest.MatchString(digest) {
		return nil, ErrFileNotFound
	}
	var raw string
	if err := s.db.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key=? AND config_json->>'digest'=? LIMIT 1`, siteBackgroundPrefix+themeID, digest).Scan(&raw).Error; err != nil {
		return nil, err
	}
	var file siteBackground
	if err := json.Unmarshal([]byte(raw), &file); err != nil || len(file.Content) == 0 || file.Digest != digest || (file.MIME != "image/png" && file.MIME != "image/jpeg" && file.MIME != "image/webp") {
		return nil, ErrFileNotFound
	}
	return &StoredFile{MimeType: file.MIME, Bytes: int64(len(file.Content)), Content: file.Content}, nil
}
