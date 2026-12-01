package handler

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infinite-canvas/server/internal/service"
)

const maxTaskCaptureBodyBytes = 2 << 20

var taskVerifyClient = &http.Client{
	Timeout: 10 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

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
func (h *ProxyHandler) verifyTaskFailed(taskID, pollURL, credentialID string) bool {
	if taskID == "" || pollURL == "" {
		return false
	}
	fetch := func(method string, body []byte) (int, []byte, error) {
		var reader io.Reader
		header := http.Header{}
		if len(body) > 0 {
			reader = bytes.NewReader(body)
			header.Set("Content-Type", "application/json")
		}
		result, err := h.service.Do(service.ProxyRequest{
			CredentialID: credentialID,
			TargetURL:    pollURL,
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
	statusCode, body, err := fetch(http.MethodGet, nil)
	if err != nil {
		return false
	}
	// 部分图片任务查询接口 GET 不支持，需要退回 POST；先模拟前端重试，避免把 404 误判成任务失败。
	if statusCode == http.StatusBadRequest || statusCode == http.StatusNotFound || statusCode == http.StatusMethodNotAllowed || statusCode == http.StatusUnsupportedMediaType || statusCode == http.StatusUnprocessableEntity {
		fallbackBody, _ := json.Marshal(map[string]string{"task_id": taskID})
		if retryStatus, retryPayload, retryErr := fetch(http.MethodPost, fallbackBody); retryErr == nil {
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
		for _, resultURL := range findResultURLs(payload) {
			if !sourceURLReachable(resultURL) {
				return true
			}
		}
		return false
	}
	if len(findResultURLs(payload)) == 0 && hasPayloadError(payload) {
		return true
	}
	return false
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
			for _, key := range []string{"url", "video_url", "result_url", "uri", "object", "download_url", "output_url"} {
				if raw, ok := item[key]; ok {
					if text := stringValue(raw); strings.HasPrefix(text, "http://") || strings.HasPrefix(text, "https://") {
						urls = append(urls, text)
					}
				}
			}
			for _, key := range []string{"task", "data", "result", "response", "content", "images", "videos", "samples", "generatedSamples"} {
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

func sourceURLReachable(raw string) bool {
	if strings.HasPrefix(raw, "data:") {
		if index := strings.Index(raw, ";base64,"); index >= 0 {
			decoded, err := base64.StdEncoding.DecodeString(raw[index+len(";base64,"):])
			return err == nil && len(bytes.TrimSpace(decoded)) > 0
		}
		return false
	}
	if !isPublicHTTPURL(raw) {
		return false
	}
	request, err := http.NewRequest(http.MethodGet, raw, nil)
	if err != nil {
		return false
	}
	request.Header.Set("Range", "bytes=0-1023")
	response, err := taskVerifyClient.Do(request)
	if err != nil {
		return false
	}
	defer response.Body.Close()
	return response.StatusCode >= 200 && response.StatusCode < 400
}

func isPublicHTTPURL(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" || parsed.User != nil {
		return false
	}
	if ip := net.ParseIP(parsed.Hostname()); ip != nil {
		return isPublicIP(ip)
	}
	ips, err := net.LookupIP(parsed.Hostname())
	if err != nil || len(ips) == 0 {
		return false
	}
	for _, ip := range ips {
		if !isPublicIP(ip) {
			return false
		}
	}
	return true
}

func isPublicIP(ip net.IP) bool {
	return !ip.IsLoopback() && !ip.IsPrivate() && !ip.IsLinkLocalUnicast() && !ip.IsLinkLocalMulticast() && !ip.IsUnspecified() && !ip.IsMulticast()
}
