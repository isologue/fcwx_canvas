package handler

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/infinite-canvas/server/internal/service"
)

const maxTaskCaptureBodyBytes = 2 << 20

// captureTaskFromResponse 从创建响应里提取上游任务 ID / 状态轮询地址。
// 图片任务响应自带 poll_url 时优先使用；其它协议按创建地址推导。
func captureTaskFromResponse(targetURL string, body []byte) (string, string) {
	var payload any
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", ""
	}
	if !isAsyncTaskResponse(payload) {
		return "", ""
	}
	taskID := findTaskID(payload)
	if taskID == "" {
		return "", ""
	}
	if pollURL := findPollURL(payload); pollURL != "" && sameOrigin(targetURL, pollURL) {
		return taskID, pollURL
	}
	return taskID, deriveTaskPollURL(targetURL, taskID)
}

func isAsyncTaskResponse(value any) bool {
	node, ok := value.(map[string]any)
	if !ok {
		return false
	}
	if findPollURL(node) != "" {
		return true
	}
	for _, key := range []string{"task_id", "taskId", "task", "name"} {
		if raw, ok := node[key]; ok && stringValue(raw) != "" {
			return true
		}
	}
	if _, ok := node["done"].(bool); ok {
		return true
	}
	status := findTaskStatus(node)
	switch status {
	case "pending", "queued", "running", "processing", "in_progress", "created":
		return true
	}
	return false
}

func sameOrigin(left, right string) bool {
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

func findTaskID(value any) string {
	switch node := value.(type) {
	case map[string]any:
		for _, key := range []string{"task_id", "taskId", "task", "id", "name", "operation"} {
			if raw, ok := node[key]; ok {
				if text := stringValue(raw); text != "" {
					return text
				}
			}
		}
		for _, key := range []string{"data", "result", "response"} {
			if raw, ok := node[key]; ok {
				if text := findTaskID(raw); text != "" {
					return text
				}
			}
		}
	}
	return ""
}

func findPollURL(value any) string {
	switch node := value.(type) {
	case map[string]any:
		for _, key := range []string{"poll_url", "pollUrl"} {
			if raw, ok := node[key]; ok {
				if text := stringValue(raw); strings.HasPrefix(text, "http://") || strings.HasPrefix(text, "https://") {
					return text
				}
			}
		}
		for _, key := range []string{"task", "data", "result", "response"} {
			if raw, ok := node[key]; ok {
				if text := findPollURL(raw); text != "" {
					return text
				}
			}
		}
	}
	return ""
}

func stringValue(value any) string {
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

func deriveTaskPollURL(targetURL, taskID string) string {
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
		url.Path = strings.TrimRight(base, "/") + "/videos/" + escapeTaskID(taskID)
	case strings.Contains(path, "/images/"):
		base := path[:strings.Index(path, "/images/")]
		url.Path = strings.TrimRight(base, "/") + "/images/tasks/" + escapeTaskID(taskID)
	case strings.HasPrefix(taskID, "operations/") || strings.HasPrefix(taskID, "v1beta/"):
		base := strings.TrimSuffix(strings.TrimSuffix(path, "/"), "/v1beta")
		base = strings.TrimSuffix(base, "/v1")
		url.Path = strings.TrimRight(base, "/") + "/v1beta/" + strings.TrimLeft(taskID, "/")
	default:
		url.Path = strings.TrimRight(path, "/") + "/" + escapeTaskID(taskID)
	}
	url.RawQuery = ""
	return url.String()
}

func escapeTaskID(taskID string) string {
	return strings.ReplaceAll(strings.TrimSpace(taskID), " ", "%20")
}

// verifyTaskFailed 服务端自己查询上游终态；只有确认失败、或已完成但结果源不可访问时才退款。
func (h *ProxyHandler) verifyTaskFailed(taskID, pollURL, pollPath, modelName, credentialID string) bool {
	if taskID == "" || pollURL == "" {
		return false
	}
	fetch := func(target, method string, body []byte) (int, []byte, error) {
		var reader io.Reader
		header := http.Header{}
		if len(body) > 0 {
			reader = bytes.NewReader(body)
			header.Set("Content-Type", "application/json")
		}
		result, err := h.service.Do(service.ProxyRequest{
			CredentialID: credentialID,
			TargetURL:    target,
			Method:       method,
			Header:       header,
			Body:         reader,
			UserIsAdmin:  false,
		})
		if err != nil {
			return 0, nil, err
		}
		defer result.Body.Close()
		payload, err := io.ReadAll(io.LimitReader(result.Body, maxTaskCaptureBodyBytes))
		return result.Status, payload, err
	}
	statusCode, body, err := fetch(pollURL, http.MethodGet, nil)
	if err != nil {
		return false
	}
	// 部分图片任务查询接口 GET 不支持，需要退回 POST；先模拟前端重试，避免把 404 误判成任务失败。
	if statusCode == http.StatusBadRequest || statusCode == http.StatusNotFound || statusCode == http.StatusMethodNotAllowed || statusCode == http.StatusUnsupportedMediaType || statusCode == http.StatusUnprocessableEntity {
		// 图片协议前端会回退到原始 pollPath，并带上 model/task_id 查询；服务端复用同一查询方式。
		retryTarget, fallbackBody := taskRetryRequest(pollURL, pollPath, modelName, taskID)
		if retryStatus, retryPayload, retryErr := fetch(retryTarget, http.MethodPost, fallbackBody); retryErr == nil {
			statusCode, body = retryStatus, retryPayload
		}
	}
	if statusCode == http.StatusNotFound || statusCode == http.StatusGone {
		// 仅凭任务地址 404 不能证明任务失败，避免同步响应伪造任务后退款。
		return false
	}
	if statusCode < 200 || statusCode >= 300 {
		return false
	}
	var payload any
	if err := json.Unmarshal(body, &payload); err != nil {
		return false
	}
	status := findTaskStatus(payload)
	switch status {
	case "failed", "error", "cancelled", "canceled", "expired", "timeout", "timed_out":
		return true
	case "pending", "queued", "running", "processing", "in_progress", "created":
		return false
	case "completed", "complete", "succeeded", "success", "done":
		resultKind := mediaKindForTask(pollURL, pollPath, modelName)
		urls := findResultURLs(payload)
		if len(urls) == 0 {
			// OpenAI/MiniMax 的视频完成态只给 content 下载地址，没有 url 字段。
			if contentURL := taskContentURL(pollURL); contentURL != "" {
				if probe := h.taskContentProbe(credentialID, contentURL); probe != mediaUnavailable {
					return false
				}
			}
			// 完成态没有任何可用结果数据，前端会判失败，服务端同样按失败退款。
			return true
		}
		inconclusive := false
		for _, resultURL := range urls {
			headers := http.Header{}
			// Gemini 结果 URI 需要渠道 key；只对精确匹配的 Gemini files 路径带 key。
			probeURL := resultURL
			if resultKind == "video" && isGeminiResultURL(resultURL) {
				key, err := h.service.CredentialKey(credentialID)
				if err != nil || key == "" {
					inconclusive = true
					continue
				}
				headers.Set("x-goog-api-key", key)
				if parsed, parseErr := url.Parse(resultURL); parseErr == nil {
					query := parsed.Query()
					if query.Get("key") == "" {
						query.Set("key", key)
						parsed.RawQuery = query.Encode()
						probeURL = parsed.String()
					}
				}
			}
			switch sourceURLProbe(probeURL, resultKind, headers) {
			case mediaAvailable:
				return false
			case mediaInconclusive:
				inconclusive = true
			}
		}
		// 有结果但无法完成媒体校验时不能按失败退款，避免误退成功结果。
		if inconclusive {
			return false
		}
		return true
	}
	if len(findResultURLs(payload)) == 0 && hasPayloadError(payload) {
		return true
	}
	return false
}
func taskContentURL(pollURL string) string {
	parsed, err := url.Parse(pollURL)
	if err != nil || !strings.Contains(parsed.Path, "/videos/") {
		return ""
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/") + "/content"
	return parsed.String()
}

func (h *ProxyHandler) taskContentProbe(credentialID, target string) mediaProbe {
	header := http.Header{}
	header.Set("Range", "bytes=0-1048575")
	result, err := h.service.Do(service.ProxyRequest{
		CredentialID: credentialID,
		TargetURL:    target,
		Method:       http.MethodGet,
		Header:       header,
		UserIsAdmin:  false,
	})
	if err != nil {
		return mediaUnavailable
	}
	defer result.Body.Close()
	if result.Status < 200 || result.Status >= 300 {
		return mediaUnavailable
	}
	data, err := io.ReadAll(io.LimitReader(result.Body, 1<<20))
	if err != nil {
		return mediaUnavailable
	}
	if validMediaBytes(data, "video", result.Header.Get("Content-Type")) {
		return mediaAvailable
	}
	if definitelyNotMedia(data, result.Header.Get("Content-Type")) {
		return mediaUnavailable
	}
	if responseLooksTruncated(result.Status, result.Header.Get("Content-Range"), result.Header.Get("Content-Length"), int64(len(data)), 1<<20) {
		return mediaInconclusive
	}
	return mediaUnavailable
}
func taskRetryRequest(pollURL, pollPath, modelName, taskID string) (string, []byte) {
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
func findTaskStatus(value any) string {
	switch node := value.(type) {
	case map[string]any:
		for _, key := range []string{"status", "state", "outcome"} {
			if raw, ok := node[key]; ok {
				if text := stringValue(raw); text != "" {
					return strings.ToLower(text)
				}
			}
		}
		if done, ok := node["done"].(bool); ok && done {
			return "done"
		}
		for _, key := range []string{"task", "data", "result", "response"} {
			if raw, ok := node[key]; ok {
				if text := findTaskStatus(raw); text != "" {
					return text
				}
			}
		}
	}
	return ""
}

func findResultURLs(value any) []string {
	urls := make([]string, 0, 2)
	var walk func(any)
	walk = func(node any) {
		switch item := node.(type) {
		case map[string]any:
			for _, key := range []string{"url", "video_url", "result_url", "uri", "object", "download_url", "output_url", "dataUrl"} {
				if raw, ok := item[key]; ok {
					if text := stringValue(raw); strings.HasPrefix(text, "http://") || strings.HasPrefix(text, "https://") || strings.HasPrefix(text, "data:") {
						urls = append(urls, text)
					}
				}
			}
			for _, key := range []string{"b64_json", "b64"} {
				if raw, ok := item[key]; ok {
					if text := stringValue(raw); text != "" {
						urls = append(urls, "data:application/octet-stream;base64,"+text)
					}
				}
			}
			// Gemini 图片：candidates[].content.parts[].inlineData.data
			for _, key := range []string{"inlineData", "inline_data"} {
				if raw, ok := item[key]; ok {
					if inline, ok := raw.(map[string]any); ok {
						data := stringValue(inline["data"])
						mimeType := stringValue(inline["mimeType"])
						if mimeType == "" {
							mimeType = stringValue(inline["mime_type"])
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
			for _, key := range []string{"task", "data", "result", "response", "content", "images", "videos", "samples", "generatedSamples", "candidates", "parts", "generateVideoResponse", "video"} {
				if raw, ok := item[key]; ok {
					walk(raw)
				}
			}
		case []any:
			for _, entry := range item {
				walk(entry)
			}
		}
	}
	walk(value)
	return urls
}

func hasPayloadError(value any) bool {
	switch node := value.(type) {
	case map[string]any:
		if raw, ok := node["error"]; ok {
			switch item := raw.(type) {
			case string:
				if strings.TrimSpace(item) != "" {
					return true
				}
			case map[string]any:
				if strings.TrimSpace(stringValue(item["message"])) != "" {
					return true
				}
				if strings.TrimSpace(stringValue(item["code"])) != "" {
					return true
				}
			}
		}
		for _, key := range []string{"fail_reason", "message"} {
			if raw, ok := node[key]; ok && stringValue(raw) != "" {
				return true
			}
		}
		for _, key := range []string{"task", "data", "result", "response"} {
			if raw, ok := node[key]; ok && hasPayloadError(raw) {
				return true
			}
		}
	}
	return false
}

type mediaProbe int

const (
	mediaUnavailable mediaProbe = iota
	mediaAvailable
	mediaInconclusive
)

func isGeminiResultURL(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(parsed.Hostname(), "generativelanguage.googleapis.com") {
		return false
	}
	path := strings.ToLower(parsed.Path)
	return strings.HasPrefix(path, "/v1beta/files/") || strings.HasPrefix(path, "/v1/files/")
}
func mediaKindForTask(pollURL, pollPath, modelName string) string {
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

func validMediaBytes(data []byte, kind, contentType string) bool {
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
	if check("image") && isImageMedia(data) {
		return true
	}
	if check("video") && isVideoMedia(data) {
		return true
	}
	if check("audio") && isAudioMedia(data) {
		return true
	}
	// 媒体 Content-Type 不能单独作为证据，必须同时能识别出对应文件头。
	_ = mediaType
	return false
}

func isImageMedia(data []byte) bool {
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

func isVideoMedia(data []byte) bool {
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

func isAudioMedia(data []byte) bool {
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
func sourceURLReachable(raw, kind string) bool {
	return sourceURLProbe(raw, kind, nil) == mediaAvailable
}

func sourceURLProbe(raw, kind string, headers http.Header) mediaProbe {
	if strings.HasPrefix(raw, "data:") {
		if index := strings.Index(raw, ";base64,"); index >= 0 {
			decoded, err := base64.StdEncoding.DecodeString(raw[index+len(";base64,"):])
			if err == nil && validMediaBytes(decoded, kind, raw[:index]) {
				return mediaAvailable
			}
		}
		return mediaUnavailable
	}
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" || parsed.User != nil {
		return mediaUnavailable
	}
	ips, err := resolvePublicIPs(parsed.Hostname())
	if err != nil || len(ips) == 0 {
		return mediaUnavailable
	}
	port := parsed.Port()
	if port == "" {
		if parsed.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	inconclusive := false
	// 多 IP 时逐个尝试；每个 IP 都来自同一次公网校验，建连不再二次解析。
	for _, ip := range ips {
		switch probeURLWithIP(parsed, ip, port, kind, headers) {
		case mediaAvailable:
			return mediaAvailable
		case mediaInconclusive:
			inconclusive = true
		}
	}
	if inconclusive {
		return mediaInconclusive
	}
	return mediaUnavailable
}

func probeReadLimit(kind string) int64 {
	if kind == "image" {
		return 16 << 20
	}
	return 1 << 20
}

func probeURLWithIP(target *url.URL, ip net.IP, port, kind string, headers http.Header) mediaProbe {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		},
		TLSClientConfig: &tls.Config{ServerName: target.Hostname()},
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport,
		Timeout:   10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	request, err := http.NewRequest(http.MethodGet, target.String(), nil)
	if err != nil {
		return mediaUnavailable
	}
	limit := probeReadLimit(kind)
	for key, values := range headers {
		for _, value := range values {
			request.Header.Add(key, value)
		}
	}
	request.Header.Set("Range", fmt.Sprintf("bytes=0-%d", limit-1))
	response, err := client.Do(request)
	if err != nil {
		return mediaUnavailable
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return mediaUnavailable
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, limit))
	if err != nil {
		return mediaUnavailable
	}
	if validMediaBytes(data, kind, response.Header.Get("Content-Type")) {
		return mediaAvailable
	}
	if definitelyNotMedia(data, response.Header.Get("Content-Type")) {
		return mediaUnavailable
	}
	if responseLooksTruncated(response.StatusCode, response.Header.Get("Content-Range"), response.Header.Get("Content-Length"), int64(len(data)), limit) {
		return mediaInconclusive
	}
	return mediaUnavailable
}

func definitelyNotMedia(data []byte, contentType string) bool {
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
func responseLooksTruncated(status int, contentRange, contentLength string, read, limit int64) bool {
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
func resolvePublicIPs(host string) ([]net.IP, error) {
	if ip := net.ParseIP(host); ip != nil {
		if !isPublicIP(ip) {
			return nil, fmt.Errorf("非公网地址")
		}
		return []net.IP{ip}, nil
	}
	ips, err := net.LookupIP(host)
	if err != nil || len(ips) == 0 {
		return nil, fmt.Errorf("域名解析失败")
	}
	for _, ip := range ips {
		if !isPublicIP(ip) {
			return nil, fmt.Errorf("域名包含非公网地址")
		}
	}
	return ips, nil
}

func isPublicIP(ip net.IP) bool {
	return !ip.IsLoopback() && !ip.IsPrivate() && !ip.IsLinkLocalUnicast() && !ip.IsLinkLocalMulticast() && !ip.IsUnspecified() && !ip.IsMulticast()
}
