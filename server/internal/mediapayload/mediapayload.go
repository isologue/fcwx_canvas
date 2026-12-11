// Package mediapayload 解析上游生成接口的响应体。
//
// 这些规则原来只服务「任务失败退款核实」，现在后端生成任务也要用同一套判断：
// 创建响应是同步结果还是异步任务、轮询到终态没有、结果地址在哪里、字节是不是真媒体。
// 统一放在这里，避免代理层和任务执行层对同一个上游响应得出不同结论。
package mediapayload

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// CaptureTask 从创建响应里提取上游任务 ID / 状态轮询地址。
// 图片任务响应自带 poll_url 时优先使用；其它协议按创建地址推导。
func CaptureTask(targetURL string, body []byte) (string, string) {
	var payload any
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", ""
	}
	if !IsAsyncTask(payload) {
		return "", ""
	}
	taskID := FindTaskID(payload)
	if taskID == "" {
		return "", ""
	}
	if pollURL := FindPollURL(payload); pollURL != "" && SameOrigin(targetURL, pollURL) {
		return taskID, pollURL
	}
	return taskID, DerivePollURL(targetURL, taskID)
}

func IsAsyncTask(value any) bool {
	node, ok := value.(map[string]any)
	if !ok {
		return false
	}
	if FindPollURL(node) != "" {
		return true
	}
	for _, key := range []string{"task_id", "taskId", "task", "name"} {
		if raw, ok := node[key]; ok && StringValue(raw) != "" {
			return true
		}
	}
	if _, ok := node["done"].(bool); ok {
		return true
	}
	switch FindTaskStatus(node) {
	case "pending", "queued", "running", "processing", "in_progress", "created":
		return true
	}
	return false
}

func SameOrigin(left, right string) bool {
	a, err := url.Parse(strings.TrimSpace(left))
	if err != nil || a.Host == "" {
		return false
	}
	b, err := url.Parse(strings.TrimSpace(right))
	if err != nil || b.Host == "" {
		return false
	}
	return strings.EqualFold(a.Scheme, b.Scheme) && strings.EqualFold(a.Host, b.Host)
}

func FindTaskID(value any) string {
	switch node := value.(type) {
	case map[string]any:
		for _, key := range []string{"task_id", "taskId", "task", "id", "name", "operation"} {
			if raw, ok := node[key]; ok {
				if text := StringValue(raw); text != "" {
					return text
				}
			}
		}
		for _, key := range []string{"data", "result", "response"} {
			if raw, ok := node[key]; ok {
				if text := FindTaskID(raw); text != "" {
					return text
				}
			}
		}
	}
	return ""
}

func FindPollURL(value any) string {
	switch node := value.(type) {
	case map[string]any:
		for _, key := range []string{"poll_url", "pollUrl"} {
			if raw, ok := node[key]; ok {
				if text := StringValue(raw); strings.HasPrefix(text, "http://") || strings.HasPrefix(text, "https://") {
					return text
				}
			}
		}
		for _, key := range []string{"task", "data", "result", "response"} {
			if raw, ok := node[key]; ok {
				if text := FindPollURL(raw); text != "" {
					return text
				}
			}
		}
	}
	return ""
}

func StringValue(value any) string {
	switch item := value.(type) {
	case string:
		return strings.TrimSpace(item)
	case json.Number:
		return item.String()
	case float64:
		return strings.TrimSpace(strings.TrimSuffix(strings.TrimSuffix(strings.TrimSpace(jsonNumberString(item)), ".0"), "."))
	}
	return ""
}

func jsonNumberString(value float64) string {
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

func DerivePollURL(targetURL, taskID string) string {
	parsed, err := http.NewRequest(http.MethodGet, targetURL, nil)
	if err != nil || parsed.URL == nil {
		return ""
	}
	url := parsed.URL
	path := url.Path
	switch {
	case strings.Contains(path, ":predictLongRunning"):
		base := path
		if index := strings.Index(base, "/models/"); index >= 0 {
			base = base[:index]
		}
		url.Path = strings.TrimRight(base, "/") + "/" + strings.TrimLeft(taskID, "/")
	case strings.Contains(path, "/videos"):
		base := path[:strings.Index(path, "/videos")]
		url.Path = strings.TrimRight(base, "/") + "/videos/" + EscapeTaskID(taskID)
	case strings.Contains(path, "/ppt/") || strings.Contains(path, "/psd/") || strings.Contains(path, "/svg/") || strings.Contains(path, "/editable-file"):
		// 可编辑文件类上游有三段式路径：创建 /ppt/generations，查询 /editable-file-tasks/<id>。
		base := path
		for _, marker := range []string{"/ppt/", "/psd/", "/svg/", "/editable-file"} {
			if index := strings.Index(base, marker); index >= 0 {
				base = base[:index]
				break
			}
		}
		url.Path = strings.TrimRight(base, "/") + "/editable-file-tasks/" + EscapeTaskID(taskID)
	case strings.Contains(path, "/images/"):
		base := path[:strings.Index(path, "/images/")]
		url.Path = strings.TrimRight(base, "/") + "/images/tasks/" + EscapeTaskID(taskID)
	case strings.HasPrefix(taskID, "operations/") || strings.HasPrefix(taskID, "v1beta/"):
		base := strings.TrimSuffix(strings.TrimSuffix(path, "/"), "/v1beta")
		base = strings.TrimSuffix(base, "/v1")
		url.Path = strings.TrimRight(base, "/") + "/v1beta/" + strings.TrimLeft(taskID, "/")
	default:
		url.Path = strings.TrimRight(path, "/") + "/" + EscapeTaskID(taskID)
	}
	url.RawQuery = ""
	return url.String()
}

func EscapeTaskID(taskID string) string {
	return strings.ReplaceAll(strings.TrimSpace(taskID), " ", "%20")
}

func FindTaskStatus(value any) string {
	switch node := value.(type) {
	case map[string]any:
		for _, key := range []string{"status", "state", "outcome"} {
			if raw, ok := node[key]; ok {
				if text := StringValue(raw); text != "" {
					return strings.ToLower(text)
				}
			}
		}
		if done, ok := node["done"].(bool); ok && done {
			return "done"
		}
		for _, key := range []string{"task", "data", "result", "response"} {
			if raw, ok := node[key]; ok {
				if text := FindTaskStatus(raw); text != "" {
					return text
				}
			}
		}
	}
	return ""
}

// TaskStatusGroup 把上游状态归一到 pending / succeeded / failed / unknown。
func TaskStatusGroup(status string) string {
	switch status {
	case "failed", "error", "cancelled", "canceled", "expired", "timeout", "timed_out":
		return "failed"
	case "completed", "complete", "succeeded", "success", "done", "finished":
		return "succeeded"
	case "pending", "queued", "running", "processing", "in_progress", "created", "waiting", "submitted":
		return "pending"
	}
	return "unknown"
}

// ResultURL 是带角色信息的结果地址。
//
// 文件类上游会同时给出 primary_url（主文件）与 zip_url（打包），
// 两者都是可下载 URL，但语义完全不同：主文件缺失时不能拿 ZIP 顶上，
// 否则用户没拿到主文件却被按成功收费。其余媒体没有角色概念，Role 为空。
type ResultURL struct {
	URL  string
	Role string
}

// FindResultURLsWithRole 与 FindResultURLs 逻辑一致，但保留字段角色。
// 只在文件任务需要区分主文件/ZIP 时使用，其他媒体继续用不带角色的版本。
func FindResultURLsWithRole(value any) []ResultURL {
	results := make([]ResultURL, 0, 2)
	var walk func(any)
	walk = func(node any) {
		switch item := node.(type) {
		case map[string]any:
			for _, key := range []string{"primary_url", "zip_url"} {
				if raw, ok := item[key]; ok {
					if text := StringValue(raw); strings.HasPrefix(text, "http://") || strings.HasPrefix(text, "https://") || strings.HasPrefix(text, "data:") {
						role := "primary"
						if key == "zip_url" {
							role = "zip"
						}
						results = append(results, ResultURL{URL: text, Role: role})
					}
				}
			}
			for _, key := range []string{"task", "data", "result", "response", "content", "file", "files", "output"} {
				if raw, ok := item[key]; ok {
					walk(raw)
				}
			}
		case []any:
			for _, child := range item {
				walk(child)
			}
		}
	}
	walk(value)
	return dedupeResultURLs(results)
}

func dedupeResultURLs(values []ResultURL) []ResultURL {
	seen := make(map[string]bool, len(values))
	out := make([]ResultURL, 0, len(values))
	for _, value := range values {
		if seen[value.URL] {
			continue
		}
		seen[value.URL] = true
		out = append(out, value)
	}
	return out
}

func FindResultURLs(value any) []string {
	urls := make([]string, 0, 2)
	var walk func(any)
	walk = func(node any) {
		switch item := node.(type) {
		case map[string]any:
			for _, key := range []string{"url", "video_url", "result_url", "uri", "object", "download_url", "output_url", "dataUrl", "primary_url", "zip_url", "file_url", "audio_url"} {
				if raw, ok := item[key]; ok {
					if text := StringValue(raw); strings.HasPrefix(text, "http://") || strings.HasPrefix(text, "https://") || strings.HasPrefix(text, "data:") {
						urls = append(urls, text)
					}
				}
			}
			for _, key := range []string{"b64_json", "b64"} {
				if raw, ok := item[key]; ok {
					if text := StringValue(raw); text != "" {
						urls = append(urls, "data:application/octet-stream;base64,"+text)
					}
				}
			}
			// Gemini 图片：candidates[].content.parts[].inlineData.data
			for _, key := range []string{"inlineData", "inline_data"} {
				if raw, ok := item[key]; ok {
					if inline, ok := raw.(map[string]any); ok {
						data := StringValue(inline["data"])
						mimeType := StringValue(inline["mimeType"])
						if mimeType == "" {
							mimeType = StringValue(inline["mime_type"])
						}
						if data != "" {
							if mimeType == "" {
								mimeType = "application/octet-stream"
							}
							urls = append(urls, "data:"+mimeType+";base64,"+data)
						}
					}
				}
			}
			for _, key := range []string{"task", "data", "result", "response", "content", "images", "videos", "audios", "samples", "generatedVideos", "generateVideoResponse", "candidates", "parts", "file", "files", "output", "video", "audio"} {
				if raw, ok := item[key]; ok {
					walk(raw)
				}
			}
		case []any:
			for _, child := range item {
				walk(child)
			}
		}
	}
	walk(value)
	return dedupe(urls)
}

func dedupe(values []string) []string {
	seen := make(map[string]bool, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		if seen[value] {
			continue
		}
		seen[value] = true
		out = append(out, value)
	}
	return out
}

func HasPayloadError(value any) bool {
	switch node := value.(type) {
	case map[string]any:
		if raw, ok := node["error"]; ok {
			switch item := raw.(type) {
			case string:
				if strings.TrimSpace(item) != "" {
					return true
				}
			case map[string]any:
				if strings.TrimSpace(StringValue(item["message"])) != "" {
					return true
				}
				if strings.TrimSpace(StringValue(item["code"])) != "" {
					return true
				}
			}
		}
		for _, key := range []string{"fail_reason", "message"} {
			if raw, ok := node[key]; ok && StringValue(raw) != "" {
				return true
			}
		}
		for _, key := range []string{"task", "data", "result", "response"} {
			if raw, ok := node[key]; ok && HasPayloadError(raw) {
				return true
			}
		}
	}
	return false
}

// PayloadError 尽量取出上游给出的具体错误文案，取不到返回空串。
func PayloadError(value any) string {
	switch node := value.(type) {
	case map[string]any:
		if raw, ok := node["error"]; ok {
			switch item := raw.(type) {
			case string:
				if text := strings.TrimSpace(item); text != "" {
					return text
				}
			case map[string]any:
				if text := StringValue(item["message"]); text != "" {
					return text
				}
				if text := StringValue(item["code"]); text != "" {
					return text
				}
			}
		}
		if raw, ok := node["message"]; ok {
			if text := StringValue(raw); text != "" {
				return text
			}
		}
		if raw, ok := node["fail_reason"]; ok {
			if text := StringValue(raw); text != "" {
				return text
			}
		}
		for _, key := range []string{"task", "data", "result", "response"} {
			if raw, ok := node[key]; ok {
				if text := PayloadError(raw); text != "" {
					return text
				}
			}
		}
	}
	return ""
}

func MediaKindForTask(pollURL, pollPath, modelName string) string {
	value := strings.ToLower(pollURL + " " + pollPath + " " + modelName)
	switch {
	case strings.Contains(value, ":predictlongrunning") || strings.Contains(value, "/videos/") || strings.Contains(value, "/video") || strings.Contains(value, "video"):
		return "video"
	case strings.Contains(value, "/images/") || strings.Contains(value, ":generatecontent") || strings.Contains(value, "/image") || strings.Contains(value, "image"):
		return "image"
	case strings.Contains(value, "/audio") || strings.Contains(value, "audio") || strings.Contains(value, "speech"):
		return "audio"
	}
	return ""
}

func TaskContentURL(pollURL string) string {
	parsed, err := url.Parse(pollURL)
	if err != nil || !strings.Contains(parsed.Path, "/videos/") {
		return ""
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/") + "/content"
	return parsed.String()
}

func TaskRetryRequest(pollURL, pollPath, modelName, taskID string) (string, []byte) {
	target := pollURL
	payload := map[string]string{"task_id": taskID}
	if strings.Contains(pollPath, "/images/") {
		target = pollPath
		if modelName != "" {
			payload["model"] = modelName
		}
	}
	body, _ := json.Marshal(payload)
	return target, body
}

func ValidMediaBytes(data []byte, kind, contentType string) bool {
	data = bytes.TrimSpace(data)
	if len(data) == 0 {
		return false
	}
	mediaType := ""
	if parsed, _, err := mime.ParseMediaType(strings.TrimSpace(contentType)); err == nil {
		mediaType = strings.ToLower(parsed)
	}
	check := func(value string) bool {
		switch kind {
		case "image":
			return value == "image"
		case "video":
			return value == "video"
		case "audio":
			return value == "audio"
		default:
			return value == "image" || value == "video" || value == "audio"
		}
	}
	if check("image") && IsImageMedia(data) {
		return true
	}
	if check("video") && IsVideoMedia(data) {
		return true
	}
	if check("audio") && IsAudioMedia(data) {
		return true
	}
	// 媒体 Content-Type 不能单独作为证据，必须同时能识别出对应文件头。
	_ = mediaType
	return false
}

func IsImageMedia(data []byte) bool {
	if len(data) < 4 {
		return false
	}
	// 完整解码，不能只依赖配置头。
	if _, _, err := image.Decode(bytes.NewReader(data)); err == nil {
		return true
	}
	if len(data) >= 20 && string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		riffSize := int(binary.LittleEndian.Uint32(data[4:8]))
		return riffSize+8 == len(data)
	}
	if brand := ftypBrand(data); brand == "avif" || brand == "heic" || brand == "mif1" || brand == "msf1" {
		return hasBox(data, "meta") && hasBox(data, "mdat")
	}
	head := strings.ToLower(string(data[:minInt(len(data), 2048)]))
	lower := strings.ToLower(string(data))
	return strings.Contains(head, "<svg") && strings.Contains(lower, "</svg>")
}

func IsVideoMedia(data []byte) bool {
	if len(data) < 24 {
		return false
	}
	if brand := ftypBrand(data); brand != "" {
		switch brand {
		case "isom", "iso2", "iso5", "iso6", "mp41", "mp42", "avc1", "m4v ", "3gp4", "3gp5", "qt  ":
			return hasBox(data, "moov") || hasBox(data, "mdat") || hasBox(data, "moof")
		}
	}
	if bytes.HasPrefix(data, []byte{0x1a, 0x45, 0xdf, 0xa3}) {
		// EBML + Segment ID 0x18538067
		return bytes.Contains(data[:minInt(len(data), 4096)], []byte{0x18, 0x53, 0x80, 0x67})
	}
	if string(data[0:4]) == "OggS" && len(data) > 64 && data[4] == 0 {
		return true
	}
	if string(data[0:4]) == "RIFF" && string(data[8:12]) == "AVI " {
		return hasAtLeastOne(data, []byte("LIST"), []byte("movi"))
	}
	if data[0] == 0x00 && data[1] == 0x00 && data[2] == 0x01 && (data[3] == 0xba || data[3] == 0xb3) {
		return bytes.Count(data, []byte{0x00, 0x00, 0x01}) >= 2
	}
	if len(data) > 376 && data[0] == 0x47 && data[188] == 0x47 {
		return true
	}
	return false
}

func IsAudioMedia(data []byte) bool {
	if len(data) < 8 {
		return false
	}
	if string(data[0:3]) == "ID3" && len(data) > 10 {
		return true
	}
	if string(data[0:4]) == "fLaC" && len(data) > 42 {
		return true
	}
	if string(data[0:5]) == "#!AMR" && len(data) > 10 {
		return true
	}
	if string(data[0:4]) == "OggS" && len(data) > 64 && data[4] == 0 {
		return true
	}
	if string(data[0:4]) == "RIFF" && string(data[8:12]) == "WAVE" {
		return len(data) > 44 && hasAtLeastOne(data, []byte("fmt "), []byte("data"))
	}
	if brand := ftypBrand(data); brand != "" {
		switch brand {
		case "M4A ", "M4B ", "mp42", "isom":
			return hasBox(data, "moov") || hasBox(data, "mdat")
		}
	}
	return len(data) > 64 && data[0] == 0xff && (data[1]&0xe0) == 0xe0
}

func ftypBrand(data []byte) string {
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		return strings.ToLower(string(data[8:12]))
	}
	return ""
}

func hasBox(data []byte, name string) bool {
	for offset := 0; offset+8 <= len(data) && offset < 16<<20; {
		size := int(binary.BigEndian.Uint32(data[offset : offset+4]))
		boxType := string(data[offset+4 : offset+8])
		header := 8
		if size == 1 {
			if offset+16 > len(data) {
				return false
			}
			large := binary.BigEndian.Uint64(data[offset+8 : offset+16])
			if large > uint64(len(data)-offset) {
				return false
			}
			size = int(large)
			header = 16
		} else if size == 0 {
			size = len(data) - offset
		}
		if size < header || size > len(data)-offset {
			return false
		}
		if boxType == name {
			return true
		}
		offset += size
	}
	return false
}

func hasAtLeastOne(data []byte, needles ...[]byte) bool {
	for _, needle := range needles {
		if bytes.Contains(data, needle) {
			return true
		}
	}
	return false
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func DefinitelyNotMedia(data []byte, contentType string) bool {
	if parsed, _, err := mime.ParseMediaType(strings.TrimSpace(contentType)); err == nil {
		switch strings.ToLower(parsed) {
		case "text/html", "application/json", "text/plain", "application/xml", "text/xml":
			return true
		}
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return true
	}
	switch trimmed[0] {
	case '<', '{', '[':
		return true
	}
	return false
}

// DecodeDataURL 把 data: 地址解成字节和声明的 MIME。
func DecodeDataURL(raw string) ([]byte, string, bool) {
	index := strings.Index(raw, ";base64,")
	if !strings.HasPrefix(raw, "data:") || index < 0 {
		return nil, "", false
	}
	meta := raw[len("data:"):index]
	if comma := strings.Index(meta, ","); comma >= 0 {
		meta = meta[:comma]
	}
	decoded, err := base64.StdEncoding.DecodeString(raw[index+len(";base64,"):])
	if err != nil {
		return nil, "", false
	}
	return decoded, meta, true
}

// ResponseLooksTruncated 判断读到的字节是不是被截断的片段。
func ResponseLooksTruncated(status int, contentRange, contentLength string, read, limit int64) bool {
	if status == http.StatusPartialContent {
		if slash := strings.LastIndex(contentRange, "/"); slash >= 0 {
			if total, err := strconv.ParseInt(strings.TrimSpace(contentRange[slash+1:]), 10, 64); err == nil {
				return total > read
			}
		}
		// 206 但没有总长度：至少说明响应是分片的。
		return true
	}
	if total, err := strconv.ParseInt(strings.TrimSpace(contentLength), 10, 64); err == nil {
		return total > read
	}
	// 没有长度头，且已经读满 LimitReader：无法证明响应完整，不能据此判源失效。
	return limit > 0 && read >= limit
}

// ErrorMessage 拼接便于排查的说明。
func ErrorMessage(format string, args ...any) string {
	return fmt.Sprintf(format, args...)
}
