package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

const (
	// 单张提示词配图上限，与既有行为一致。
	maxPromptImageBytes = 25 * 1024 * 1024
	promptFetchTimeout  = 60 * time.Second
)

// 去掉 markdown 里的外链图片，preview 只保留文字。
var markdownImagePattern = regexp.MustCompile(`!\[[^\]]*]\([^)]+\)`)

// PromptSyncResult 是单个来源的同步结果。
type PromptSyncResult struct {
	SourceID      string `json:"sourceId"`
	SourceName    string `json:"sourceName"`
	Count         int    `json:"count"`
	LastSuccessAt string `json:"lastSuccessAt"`
	LastSyncAt    string `json:"lastSyncAt"`
	LastError     string `json:"lastError"`
	Success       bool   `json:"success"`
}

// PromptSyncSummary 汇总一次批量同步。
type PromptSyncSummary struct {
	Results      []PromptSyncResult `json:"results"`
	Total        int                `json:"total"`
	SuccessCount int                `json:"successCount"`
	FailureCount int                `json:"failureCount"`
}

// PromptSyncService 负责从来源同步提示词与配图。
type PromptSyncService struct {
	db        *gorm.DB
	admin     *PromptSourceAdminService
	client    *http.Client
	publicDir string
}

func NewPromptSyncService(db *gorm.DB, admin *PromptSourceAdminService) *PromptSyncService {
	publicDir := strings.TrimSpace(os.Getenv("PUBLIC_DIR"))
	if publicDir == "" {
		publicDir = "public"
	}
	return &PromptSyncService{db: db, admin: admin, client: &http.Client{Timeout: promptFetchTimeout}, publicDir: publicDir}
}

// SyncSource 同步单个来源。
func (s *PromptSyncService) SyncSource(sourceID string) (*PromptSyncResult, error) {
	settings, err := s.admin.Settings()
	if err != nil {
		return nil, err
	}
	var target *model.PromptSource
	for index := range settings.Sources {
		if settings.Sources[index].ID == sourceID {
			target = &settings.Sources[index]
			break
		}
	}
	if target == nil {
		return nil, ErrPromptSourceNotFound
	}
	return s.syncOne(*target, settings)
}

// SyncAll 同步所有已启用的来源。
func (s *PromptSyncService) SyncAll() (*PromptSyncSummary, error) {
	settings, err := s.admin.Settings()
	if err != nil {
		return nil, err
	}
	results := make([]PromptSyncResult, 0, len(settings.Sources))
	for _, source := range settings.Sources {
		if !source.Enabled {
			continue
		}
		result, err := s.syncOne(source, settings)
		if err != nil {
			return nil, err
		}
		results = append(results, *result)
	}
	return summarizeSync(results), nil
}

// SyncDue 只同步到了同步间隔的来源。
func (s *PromptSyncService) SyncDue() (*PromptSyncSummary, error) {
	settings, err := s.admin.Settings()
	if err != nil {
		return nil, err
	}
	if settings.Schedule.IntervalMinutes <= 0 {
		return summarizeSync(nil), nil
	}
	maxAge := time.Duration(settings.Schedule.IntervalMinutes) * time.Minute

	results := make([]PromptSyncResult, 0, len(settings.Sources))
	for _, source := range settings.Sources {
		if !source.Enabled {
			continue
		}
		status, ok := settings.Statuses[source.ID]
		/*
		 * 用「上次尝试时间」而不是「上次成功时间」判断是否到期：
		 * 上游长期失败的来源如果按 lastError 判断，会变成每次调用都重试，
		 * 后台每次打开提示词页都要等它跑完（实测单源能拖到 25 秒以上）。
		 * 失败也按同一间隔冷却，避免反复打上游。
		 */
		var lastAttempt time.Time
		if ok {
			for _, value := range []string{status.LastSyncAt, status.LastSuccessAt} {
				if value == "" {
					continue
				}
				if parsed, err := time.Parse(time.RFC3339, value); err == nil {
					lastAttempt = parsed
					break
				}
			}
		}
		if !lastAttempt.IsZero() && time.Since(lastAttempt) < maxAge {
			continue
		}
		result, err := s.syncOne(source, settings)
		if err != nil {
			return nil, err
		}
		results = append(results, *result)
	}
	return summarizeSync(results), nil
}

// syncOne 是单个来源的同步主体。
func (s *PromptSyncService) syncOne(source model.PromptSource, settings *model.PromptSourceSettings) (*PromptSyncResult, error) {
	lockKey := promptSourceLockKey(source.ID)
	release, locked, err := s.acquireLock(lockKey)
	if err != nil {
		return nil, err
	}
	if !locked {
		// 与既有行为一致：正在同步时直接报错，让调用方稍后重试。
		return nil, fmt.Errorf("%s 正在同步，请稍后再试", source.Name)
	}
	defer release()

	syncAt := time.Now().UTC().Format(time.RFC3339)
	failureMap := map[string]model.PromptSyncFailure{}
	if previous, ok := settings.Statuses[source.ID]; ok {
		for _, failure := range previous.Failures {
			failureMap[failure.IdentityKey] = failure
		}
	}

	data, fetchErr := s.fetchSourceJSON(source)
	if fetchErr != nil {
		return s.recordFailure(source, settings, syncAt, fetchErr), nil
	}
	items, parseErr := ParsePromptSourceData(data, source)
	if parseErr != nil {
		return s.recordFailure(source, settings, syncAt, parseErr), nil
	}

	tombstones, err := s.listDeletedIdentityKeys(source.ID)
	if err != nil {
		return nil, err
	}

	seen := make([]string, 0, len(items))
	failures := make([]string, 0)
	for _, item := range items {
		identityKey := promptIdentity(item)
		seen = append(seen, identityKey)
		// 管理员删过的条目不要因为上游还在就加回来。
		if tombstones[identityKey] {
			continue
		}

		normalized := promptData(item)
		contentHash := hashPromptForSync(normalized, item.CoverURL, item.ReferenceImageURLs)

		existing, err := s.readStoredPrompt(source.ID, identityKey)
		if err != nil {
			return nil, err
		}
		if existing != nil && existing.ContentHash == contentHash {
			if err := s.touchStoredPrompt(source.ID, identityKey, source.Name); err != nil {
				return nil, err
			}
			continue
		}

		images, imageFailures := s.downloadPromptImages(item)
		for _, imageFailure := range imageFailures {
			failures = append(failures, fmt.Sprintf("%s: %s", item.Title, imageFailure))
		}

		sourceURL := source.Homepage
		if item.SourceURL != nil {
			sourceURL = *item.SourceURL
		}
		upsertErr := s.upsertPromptBundle(promptBundleInput{
			SourceID:    source.ID,
			SourceName:  source.Name,
			PromptID:    item.ID,
			IdentityKey: identityKey,
			Title:       item.Title,
			SourceURL:   sourceURL,
			Data:        normalized,
			ContentHash: contentHash,
			Images:      images,
		})
		if upsertErr != nil {
			failures = append(failures, fmt.Sprintf("%s: %v", item.Title, upsertErr))
		}

		itemFailure := model.PromptSyncFailure{
			PromptID:    item.ID,
			IdentityKey: identityKey,
			Title:       item.Title,
			UpdatedAt:   syncAt,
		}
		if len(imageFailures) > 0 {
			itemFailure.Kind = "image"
			itemFailure.Error = strings.Join(imageFailures, "；")
		}
		if upsertErr != nil {
			itemFailure.Kind = "prompt"
			if itemFailure.Error != "" {
				itemFailure.Error = itemFailure.Error + "；" + upsertErr.Error()
			} else {
				itemFailure.Error = upsertErr.Error()
			}
		}
		if itemFailure.Error != "" {
			failureMap[identityKey] = itemFailure
		} else {
			delete(failureMap, identityKey)
		}
	}

	if err := s.markMissingPrompts(source.ID, seen); err != nil {
		return nil, err
	}
	count, err := s.countVisiblePrompts(source.ID)
	if err != nil {
		return nil, err
	}

	failureList := make([]model.PromptSyncFailure, 0, len(failureMap))
	for _, failure := range failureMap {
		failureList = append(failureList, failure)
	}
	sort.Slice(failureList, func(i, j int) bool { return failureList[i].Title < failureList[j].Title })

	lastSuccessAt := syncAt
	if len(failureList) > 0 {
		// 有失败时保留上次成功时间，避免把「部分失败」当成「从未成功」。
		if previous, ok := settings.Statuses[source.ID]; ok {
			lastSuccessAt = previous.LastSuccessAt
		}
	}
	lastError := strings.Join(head(failures, 5), "；")
	if lastError == "" && len(failureList) > 0 {
		lastError = fmt.Sprintf("仍有 %d 条失败记录", len(failureList))
	}
	status := model.PromptSourceStatus{
		SourceID:      source.ID,
		Count:         count,
		TotalCount:    len(items),
		FailedCount:   len(failureList),
		LastSuccessAt: lastSuccessAt,
		LastSyncAt:    syncAt,
		LastError:     lastError,
		Failures:      failureList,
	}
	if err := s.admin.UpdateStatus(status, true); err != nil {
		return nil, err
	}
	return &PromptSyncResult{
		SourceID:      status.SourceID,
		SourceName:    source.Name,
		Count:         status.Count,
		LastSuccessAt: status.LastSuccessAt,
		LastSyncAt:    status.LastSyncAt,
		LastError:     status.LastError,
		Success:       len(failureList) == 0,
	}, nil
}

// recordFailure 把整次失败写进来源状态，沿用上次的条数与成功时间。
func (s *PromptSyncService) recordFailure(source model.PromptSource, settings *model.PromptSourceSettings, syncAt string, cause error) *PromptSyncResult {
	previous := settings.Statuses[source.ID]
	status := model.PromptSourceStatus{
		SourceID:      source.ID,
		Count:         previous.Count,
		TotalCount:    0,
		FailedCount:   0,
		LastSuccessAt: previous.LastSuccessAt,
		LastSyncAt:    syncAt,
		LastError:     cause.Error(),
		Failures:      previous.Failures,
	}
	_ = s.admin.UpdateStatus(status, true)
	return &PromptSyncResult{
		SourceID:      status.SourceID,
		SourceName:    source.Name,
		Count:         status.Count,
		LastSuccessAt: status.LastSuccessAt,
		LastSyncAt:    status.LastSyncAt,
		LastError:     status.LastError,
		Success:       false,
	}
}

// acquireLock 用会话级 advisory lock 保证同一来源不会被并发同步。
func (s *PromptSyncService) acquireLock(key int64) (func(), bool, error) {
	sqlDB, err := s.db.DB()
	if err != nil {
		return nil, false, err
	}
	ctx := context.Background()
	conn, err := sqlDB.Conn(ctx)
	if err != nil {
		return nil, false, err
	}
	var locked bool
	if err := conn.QueryRowContext(ctx, `SELECT pg_try_advisory_lock($1)`, key).Scan(&locked); err != nil {
		_ = conn.Close()
		return nil, false, err
	}
	if !locked {
		_ = conn.Close()
		return nil, false, nil
	}
	release := func() {
		_, _ = conn.ExecContext(context.Background(), `SELECT pg_advisory_unlock($1)`, key)
		_ = conn.Close()
	}
	return release, true, nil
}

// fetchSourceJSON 读取来源 JSON：站内路径读文件，其余走 HTTP。
func (s *PromptSyncService) fetchSourceJSON(source model.PromptSource) (any, error) {
	target := strings.TrimSpace(source.URL)
	if target == "" {
		return nil, fmt.Errorf("JSON URL 不能为空")
	}

	var raw []byte
	if strings.HasPrefix(target, "/") {
		path := filepath.Join(s.publicDir, filepath.FromSlash(strings.TrimLeft(target, "/")))
		content, err := os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("读取站内提示词文件失败: %w", err)
		}
		raw = content
	} else {
		response, err := s.client.Get(target)
		if err != nil {
			return nil, fmt.Errorf("请求失败: %w", err)
		}
		defer response.Body.Close()
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			return nil, fmt.Errorf("请求失败：HTTP %d", response.StatusCode)
		}
		content, err := io.ReadAll(io.LimitReader(response.Body, 256*1024*1024))
		if err != nil {
			return nil, fmt.Errorf("读取响应失败: %w", err)
		}
		raw = content
	}

	var data any
	if err := json.Unmarshal(raw, &data); err != nil {
		return nil, fmt.Errorf("JSON 解析失败: %w", err)
	}
	return data, nil
}

// promptImageInput 是待写入的一张配图。
type promptImageInput struct {
	Role        string
	Index       int
	SourceURL   string
	MimeType    string
	Content     []byte
	ContentHash string
}

// downloadPromptImages 下载封面与参考图。单张失败只记入 failures，提示词本身仍会入库。
func (s *PromptSyncService) downloadPromptImages(item RawPrompt) ([]promptImageInput, []string) {
	inputs := make([]promptImageInput, 0, 1+len(item.ReferenceImageURLs))
	if item.CoverURL != "" {
		inputs = append(inputs, promptImageInput{Role: model.PromptImageRoleCover, Index: 0, SourceURL: item.CoverURL})
	}
	for index, url := range item.ReferenceImageURLs {
		inputs = append(inputs, promptImageInput{Role: model.PromptImageRoleRef, Index: index, SourceURL: url})
	}

	out := make([]promptImageInput, 0, len(inputs))
	failures := make([]string, 0)
	seenURL := map[string]bool{}
	seenHash := map[string]bool{}
	for _, input := range inputs {
		// 来源里封面和参考图可能是同一张，按 URL / 内容哈希去重，避免详情里出现重复图片。
		if seenURL[input.SourceURL] {
			continue
		}
		content, mimeType, err := s.loadPromptImage(input.SourceURL)
		if err != nil {
			failures = append(failures, err.Error())
			continue
		}
		digest := sha256.Sum256(content)
		hash := hex.EncodeToString(digest[:])
		if seenHash[hash] {
			continue
		}
		seenURL[input.SourceURL] = true
		seenHash[hash] = true
		input.Content = content
		input.MimeType = mimeType
		input.ContentHash = hash
		out = append(out, input)
	}
	return out, failures
}

// loadPromptImage 读取站内图片或下载远程图片，并校验类型与大小。
func (s *PromptSyncService) loadPromptImage(sourceURL string) ([]byte, string, error) {
	if strings.HasPrefix(sourceURL, "/") {
		path := filepath.Join(s.publicDir, filepath.FromSlash(strings.TrimLeft(sourceURL, "/")))
		content, err := os.ReadFile(path)
		if err != nil {
			return nil, "", fmt.Errorf("读取站内图片失败: %w", err)
		}
		if len(content) == 0 {
			return nil, "", fmt.Errorf("图片内容为空")
		}
		if len(content) > maxPromptImageBytes {
			return nil, "", fmt.Errorf("图片超过 25MB")
		}
		mimeType := ResolveImageMime(content, "")
		if !strings.HasPrefix(mimeType, "image/") {
			return nil, "", fmt.Errorf("资源不是支持的图片格式")
		}
		return content, mimeType, nil
	}

	response, err := s.client.Get(sourceURL)
	if err != nil {
		return nil, "", fmt.Errorf("图片下载失败: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, "", fmt.Errorf("图片下载失败：HTTP %d", response.StatusCode)
	}
	if response.ContentLength > maxPromptImageBytes {
		return nil, "", fmt.Errorf("图片超过 25MB")
	}
	content, err := io.ReadAll(io.LimitReader(response.Body, maxPromptImageBytes+1))
	if err != nil {
		return nil, "", fmt.Errorf("图片下载中断: %w", err)
	}
	if len(content) == 0 {
		return nil, "", fmt.Errorf("图片内容为空")
	}
	if len(content) > maxPromptImageBytes {
		return nil, "", fmt.Errorf("图片超过 25MB")
	}
	declared := response.Header.Get("Content-Type")
	if index := strings.Index(declared, ";"); index >= 0 {
		declared = declared[:index]
	}
	mimeType := ResolveImageMime(content, strings.TrimSpace(declared))
	if !strings.HasPrefix(mimeType, "image/") {
		return nil, "", fmt.Errorf("资源不是支持的图片格式")
	}
	return content, mimeType, nil
}

// promptIdentity 生成条目的稳定标识。
func promptIdentity(item RawPrompt) string {
	if item.StableID != nil && strings.TrimSpace(*item.StableID) != "" {
		return strings.TrimSpace(*item.StableID)
	}
	if item.SourceURL != nil && strings.TrimSpace(*item.SourceURL) != "" {
		return strings.TrimSpace(*item.SourceURL)
	}
	digest := sha256.Sum256([]byte(item.Title + "\n" + item.Prompt))
	return hex.EncodeToString(digest[:])
}

// promptData 生成落库用的数据：外链图片字段清空，preview 去掉图片标记。
func promptData(item RawPrompt) RawPrompt {
	data := item
	if item.StableID != nil {
		data.ID = *item.StableID
	}
	data.CoverURL = ""
	data.ReferenceImageURLs = []string{}
	data.Preview = strings.TrimSpace(markdownImagePattern.ReplaceAllString(item.Preview, ""))
	return data
}

// hashPromptForSync 计算内容指纹，用于跳过未变化的条目。
//
// 序列化必须与前端一致：结构体字段顺序固定、关闭 HTML 转义，
// 否则同一份数据会算出不同指纹，导致每次同步都重下全部图片。
func hashPromptForSync(data RawPrompt, coverURL string, referenceURLs []string) string {
	payload := data
	payload.CoverURL = coverURL
	if referenceURLs == nil {
		referenceURLs = []string{}
	}
	payload.ReferenceImageURLs = referenceURLs

	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(payload); err != nil {
		return ""
	}
	// Encode 会追加换行，去掉后再哈希。
	raw := bytes.TrimRight(buffer.Bytes(), "\n")
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:])
}

// promptSourceLockKey 生成来源级别的 advisory lock 键。
//
// 取 SHA-256 前 8 个十六进制字符再转成 32 位有符号整数，
// 与既有实现保持同一个锁键，避免两套实现各锁各的。
func promptSourceLockKey(sourceID string) int64 {
	digest := sha256.Sum256([]byte("prompt-source:" + sourceID))
	encoded := hex.EncodeToString(digest[:])
	value, err := strconv.ParseUint(encoded[:8], 16, 64)
	if err != nil {
		return 0
	}
	return int64(int32(uint32(value)))
}

func summarizeSync(results []PromptSyncResult) *PromptSyncSummary {
	total := 0
	success := 0
	for _, result := range results {
		total += result.Count
		if result.Success {
			success++
		}
	}
	return &PromptSyncSummary{
		Results:      results,
		Total:        total,
		SuccessCount: success,
		FailureCount: len(results) - success,
	}
}

func head(values []string, limit int) []string {
	if len(values) <= limit {
		return values
	}
	return values[:limit]
}
