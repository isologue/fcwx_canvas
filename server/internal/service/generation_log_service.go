package service

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"gorm.io/gorm"
)

// 低于此长度不当作二进制内容，避免把普通长文本误判成 base64。
const compactBinaryMinLength = 4096

// 同步接口没有上游 task，切页后仍可能在后台请求；超过这个时间仍无结果才判中断。
const syncImagePendingTTL = 11 * time.Minute

// 判断一个字符串是否整段是 base64（可带 data URI 前缀）。
var base64ValuePattern = regexp.MustCompile(`^(?:data:[^;,]+;base64,)?[A-Za-z0-9+/\r\n]+={0,2}$`)

// GenerationLogService 负责生成记录的压缩、恢复与终态整理。
//
// 记录本体是前端维护的 JSON 数组，后端只在存取时做必要的加工：
// 入库前把超长 base64 省略（否则一条记录就能到几十 MB），
// 读取时再把被清理掉的图片节点修回可用状态。
type GenerationLogService struct {
	db *gorm.DB
}

func NewGenerationLogService(db *gorm.DB) *GenerationLogService {
	return &GenerationLogService{db: db}
}

// CompactLogTraces 压缩一条生成日志，省略请求/响应里的 base64 内容。
func CompactLogTraces(log map[string]any) map[string]any {
	items, _ := log["items"].([]any)
	if len(items) == 0 {
		return log
	}
	compacted := make([]any, 0, len(items))
	for _, raw := range items {
		item, ok := raw.(map[string]any)
		if !ok {
			compacted = append(compacted, raw)
			continue
		}
		next := make(map[string]any, len(item))
		for key, value := range item {
			next[key] = value
		}
		if value, ok := item["requestParams"]; ok {
			next["requestParams"] = prepareAiLogValue(value)
		}
		if value, ok := item["responseResult"]; ok {
			next["responseResult"] = prepareAiLogValue(value)
		}
		if task, ok := item["task"].(map[string]any); ok {
			taskCopy := make(map[string]any, len(task))
			for key, value := range task {
				taskCopy[key] = value
			}
			if value, ok := task["requestParams"]; ok {
				taskCopy["requestParams"] = prepareAiLogValue(value)
			}
			if value, ok := task["createResponse"]; ok {
				taskCopy["createResponse"] = prepareAiLogValue(value)
			}
			next["task"] = taskCopy
		}
		compacted = append(compacted, next)
	}
	log["items"] = compacted
	return log
}

// prepareAiLogValue 深度遍历，把超长 base64 字符串替换成说明文字。
func prepareAiLogValue(value any) any {
	switch node := value.(type) {
	case string:
		return compactBinaryValue(node)
	case []any:
		out := make([]any, 0, len(node))
		for _, item := range node {
			out = append(out, prepareAiLogValue(item))
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(node))
		for key, item := range node {
			out[key] = prepareAiLogValue(item)
		}
		return out
	}
	return value
}

// compactBinaryValue 省略超长 base64，保留 data URI 前缀便于识别类型。
func compactBinaryValue(value string) string {
	if len(value) < compactBinaryMinLength || !base64ValuePattern.MatchString(value) {
		return value
	}
	prefix := ""
	if comma := strings.Index(value, ","); comma >= 0 {
		prefix = value[:comma+1]
	}
	return fmt.Sprintf("%s[base64 内容已省略，共 %d 个字符]", prefix, len(value)-len(prefix))
}

// logResource 是从 user_resources 查出来的图片资源。
type logResource struct {
	StorageKey   string
	Deleted      bool
	HasFile      bool
	Bytes        int64
	MimeType     string
	MetadataJSON []byte
	metadata     map[string]any
}

// RestoreLogs 修复图片节点并补齐终态统计。
//
// 生成图片可能已被清理，画布/历史里就会只剩一个失败的占位。
// 这里按 storageKey 或 (logId, itemId, taskCreatedAt) 找回资源记录补回链接，
// 找不到的标记成 resourceDeleted，让前端显示"已删除"而不是一直转圈。
func (s *GenerationLogService) RestoreLogs(userID string, logs []any) ([]any, error) {
	if len(logs) == 0 {
		return logs, nil
	}

	// 收集需要查询的 storageKey 与 logId。
	storageKeys := make([]string, 0, len(logs))
	logIDs := make([]string, 0, len(logs))
	for _, raw := range logs {
		log, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if id, ok := log["id"].(string); ok && id != "" {
			logIDs = append(logIDs, id)
		}
		for _, image := range logImages(log) {
			if key, ok := image["storageKey"].(string); ok && key != "" {
				storageKeys = append(storageKeys, key)
			}
		}
	}
	if len(storageKeys) == 0 && len(logIDs) == 0 {
		return logs, nil
	}

	var rows []logResource
	query := s.db.Table("user_resources").
		Select(`storage_key, deleted_at IS NOT NULL AS deleted,
			EXISTS (SELECT 1 FROM user_files f WHERE f.user_id = user_resources.user_id AND f.storage_key = user_resources.storage_key) AS has_file,
			bytes, mime_type, metadata_json`).
		Where("user_id = ? AND kind = 'image'", userID)
	if len(storageKeys) > 0 && len(logIDs) > 0 {
		query = query.Where("(storage_key IN ? OR metadata_json->>'logId' IN ?)", storageKeys, logIDs)
	} else if len(storageKeys) > 0 {
		query = query.Where("storage_key IN ?", storageKeys)
	} else {
		query = query.Where("metadata_json->>'logId' IN ?", logIDs)
	}
	// 新到旧排列，关联时优先用最新的那次结果，避免重试误用上一次的图。
	if err := query.Order("created_at DESC").Scan(&rows).Error; err != nil {
		return nil, err
	}

	byKey := make(map[string]*logResource, len(rows))
	byItem := make(map[string]*logResource, len(rows))
	for index := range rows {
		row := &rows[index]
		if len(row.MetadataJSON) > 0 {
			_ = json.Unmarshal(row.MetadataJSON, &row.metadata)
		}
		byKey[row.StorageKey] = row
		if row.metadata == nil {
			continue
		}
		logID, _ := row.metadata["logId"].(string)
		itemID, _ := row.metadata["itemId"].(string)
		if logID == "" || itemID == "" {
			continue
		}
		key := itemKey(logID, itemID, row.metadata["taskCreatedAt"])
		if _, exists := byItem[key]; !exists {
			byItem[key] = row
		}
	}

	out := make([]any, 0, len(logs))
	for _, raw := range logs {
		log, ok := raw.(map[string]any)
		if !ok {
			out = append(out, raw)
			continue
		}
		out = append(out, s.restoreOneLog(log, byKey, byItem))
	}
	return out, nil
}

// restoreOneLog 处理单条日志：修图片、归一化每个 item，再补终态统计。
func (s *GenerationLogService) restoreOneLog(log map[string]any, byKey, byItem map[string]*logResource) map[string]any {
	logID, _ := log["id"].(string)

	// items 缺失时用旧的 images 字段补出来，兼容早期记录。
	rawItems, _ := log["items"].([]any)
	items := make([]any, 0, len(rawItems))
	if len(rawItems) > 0 {
		items = append(items, rawItems...)
	} else if images, ok := log["images"].([]any); ok {
		for _, raw := range images {
			image, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			items = append(items, map[string]any{
				"id":     image["id"],
				"status": "success",
				"image":  image,
			})
		}
	}

	nextItems := make([]any, 0, len(items))
	for _, raw := range items {
		item, ok := raw.(map[string]any)
		if !ok {
			nextItems = append(nextItems, raw)
			continue
		}
		itemCopy := make(map[string]any, len(item))
		for key, value := range item {
			itemCopy[key] = value
		}

		image, _ := itemCopy["image"].(map[string]any)
		var resource *logResource
		if image != nil {
			if key, ok := image["storageKey"].(string); ok && key != "" {
				resource = byKey[key]
			}
		} else {
			itemID, _ := itemCopy["id"].(string)
			resource = byItem[itemKey(logID, itemID, itemCopy["taskCreatedAt"])]
		}

		status, _ := itemCopy["status"].(string)
		// 只有确实没图、任务也没失败时才用资源补出来。
		if image == nil && resource != nil && status != "failed" {
			image = map[string]any{
				"id":         firstNonEmpty(resource.metadata["imageId"], itemCopy["id"]),
				"dataUrl":    "",
				"storageKey": resource.StorageKey,
				"width":      numberOrZero(resource.metadata["width"]),
				"height":     numberOrZero(resource.metadata["height"]),
				"bytes":      resource.Bytes,
				"mimeType":   resource.MimeType,
				"durationMs": 0,
			}
		}
		if image != nil {
			if key, ok := image["storageKey"].(string); ok && key != "" {
				imageCopy := make(map[string]any, len(image))
				for k, v := range image {
					imageCopy[k] = v
				}
				imageCopy["resourceDeleted"] = resource == nil || resource.Deleted || !resource.HasFile
				imageCopy["dataUrl"] = ""
				image = imageCopy
			}
		}
		if image != nil {
			itemCopy["image"] = image
		}
		nextItems = append(nextItems, normalizeImageLogItem(itemCopy))
	}

	log["items"] = nextItems
	return finalizeImageLog(log, nextItems)
}

// normalizeImageLogItem 把各种中间态收敛成「成功 / 失败 / 可继续轮询」三种。
func normalizeImageLogItem(item map[string]any) map[string]any {
	if image, ok := item["image"].(map[string]any); ok && image != nil {
		item["status"] = "success"
		delete(item, "task")
		item["progress"] = 100
		delete(item, "error")
		return item
	}
	status, _ := item["status"].(string)
	if status == "failed" {
		delete(item, "task")
		return item
	}
	if status == "success" {
		// 标记成功却没有图，说明结果没保存下来。
		item["status"] = "failed"
		delete(item, "task")
		item["error"] = "图片任务已完成，但图片结果未保存，请重新生成"
		return item
	}
	jobID, _ := item["jobId"].(string)
	// 取消请求超时不是任务失败；保留任务号和取消意图，交给前端继续确认。
	if jobID != "" && item["cancelPending"] == true && (status == "waiting" || status == "creating") {
		if message, ok := item["error"].(string); ok && message != "" {
			item["notice"] = message
		}
		delete(item, "error")
		item["status"] = "waiting"
		return item
	}
	if _, hasError := item["error"]; hasError {
		item["status"] = "failed"
		delete(item, "task")
		return item
	}
	// 还有任务且处于等待/生成中，才允许前端继续轮询。
	// 后端生成任务用 jobId 续查，旧记录用 task；两者都认。
	task, hasTask := item["task"].(map[string]any)
	pollable := (hasTask && task != nil || jobID != "") && (status == "waiting" || status == "creating")
	if !pollable {
		// 尚未取得 jobId 的提交由前端按阶段恢复：准备中断可重试，已发包只按原提交号核对。
		if status == "creating" && (item["submissionPhase"] == "preparing" || item["submissionPhase"] == "submitting") {
			meta, _ := item["requestMeta"].(map[string]any)
			if submitID, _ := meta["submitId"].(string); strings.TrimSpace(submitID) != "" {
				return item
			}
		}
		// 同步图片请求没有任务地址，但页面切走后旧实例仍会跑完；在 TTL 内保留生成中，
		// 等后台结果写回或前端重新发起，避免切页回来立刻显示中断。
		if pending, _ := item["syncPending"].(bool); pending && (status == "waiting" || status == "creating") {
			startedAt := numberOrZero(item["taskCreatedAt"])
			if startedAt > 0 && time.Since(time.UnixMilli(int64(startedAt))) < syncImagePendingTTL {
				return item
			}
		}
		item["status"] = "failed"
		delete(item, "task")
		item["error"] = "生成已中断，未保存可恢复的任务或图片，请重新生成"
	}
	return item
}

// finalizeImageLog 汇总条数与总状态，供列表直接展示。
func finalizeImageLog(log map[string]any, items []any) map[string]any {
	images := make([]any, 0, len(items))
	thumbs := make([]any, 0, len(items))
	successCount := 0
	failCount := 0
	pending := false
	maxDuration := numberOrZero(log["durationMs"])
	countStatus := func(status any) {
		switch status {
		case "success":
			successCount++
		case "failed":
			failCount++
		default:
			pending = true
		}
	}

	for _, raw := range items {
		item, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if image, ok := item["image"].(map[string]any); ok && image != nil {
			images = append(images, image)
			if dataURL, ok := image["dataUrl"].(string); ok && dataURL != "" {
				thumbs = append(thumbs, dataURL)
			}
		}
		countStatus(item["status"])
		duration := numberOrZero(item["waitingDurationMs"]) + numberOrZero(item["renderDurationMs"])
		if duration > maxDuration {
			maxDuration = duration
		}
	}

	// 与前端 finalizeImageLog 一致：媒体参与会话统计，但不计入图片数量。
	for _, field := range []string{"videos", "files", "audios"} {
		media, _ := log[field].([]any)
		for _, raw := range media {
			if item, ok := raw.(map[string]any); ok {
				countStatus(item["status"])
			}
		}
	}
	log["items"] = items
	log["images"] = images
	log["thumbnails"] = thumbs
	log["successCount"] = successCount
	log["failCount"] = failCount
	if len(items) > 0 {
		log["imageCount"] = len(items)
	}
	switch {
	case pending:
		log["status"] = "生成中"
	case successCount > 0:
		log["status"] = "成功"
	default:
		log["status"] = "失败"
	}
	log["durationMs"] = maxDuration
	return log
}

// logImages 取出日志里所有图片对象（items[].image 与旧版 images）。
func logImages(log map[string]any) []map[string]any {
	out := make([]map[string]any, 0, 4)
	if images, ok := log["images"].([]any); ok {
		for _, raw := range images {
			if image, ok := raw.(map[string]any); ok {
				out = append(out, image)
			}
		}
	}
	if items, ok := log["items"].([]any); ok {
		for _, raw := range items {
			item, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			if image, ok := item["image"].(map[string]any); ok && image != nil {
				out = append(out, image)
			}
		}
	}
	return out
}

// itemKey 复刻前端的关联键：logId + itemId + taskCreatedAt。
func itemKey(logID, itemID string, taskCreatedAt any) string {
	return fmt.Sprintf("%s|%s|%v", logID, itemID, taskCreatedAt)
}

func numberOrZero(value any) float64 {
	number, ok := value.(float64)
	if !ok {
		return 0
	}
	return number
}

func firstNonEmpty(values ...any) any {
	for _, value := range values {
		if text, ok := value.(string); ok && text != "" {
			return text
		}
	}
	return ""
}
