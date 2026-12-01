package handler

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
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
		retryTarget := pollURL
		payload := map[string]string{"task_id": taskID}
		if strings.Contains(pollPath, "/images/") {
			retryTarget = pollPath
			if modelName != "" {
				payload["model"] = modelName
			}
		}
		fallbackBody, _ := json.Marshal(payload)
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
		urls := findResultURLs(payload)
		if len(urls) == 0 {
			// OpenAI/MiniMax 的视频完成态只给 content 下载地址，没有 url 字段。
			if contentURL := taskContentURL(pollURL); contentURL != "" && h.taskContentAvailable(credentialID, contentURL) {
				return false
			}
			// 完成态没有任何可用结果数据，前端会判失败，服务端同样按失败退款。
			return true
		}
		for _, resultURL := range urls {
			if sourceURLReachable(resultURL) {
				return false
			}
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

func (h *ProxyHandler) taskContentAvailable(credentialID, target string) bool {
	result, err := h.service.Do(service.ProxyRequest{
		CredentialID: credentialID,
		TargetURL:    target,
		Method:       http.MethodGet,
		Header:       http.Header{},
		UserIsAdmin:  false,
	})
	if err != nil {
		return false
	}
	defer result.Body.Close()
	return result.Status >= 200 && result.Status < 300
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
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" || parsed.User != nil {
		return false
	}
	ips, err := resolvePublicIPs(parsed.Hostname())
	if err != nil || len(ips) == 0 {
		return false
	}
	// 固定校验通过的 IP 建连，避免校验和实际连接之间的 DNS 重绑定。
	pinned := ips[0]
	port := parsed.Port()
	if port == "" {
		if parsed.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, net.JoinHostPort(pinned.String(), port))
		},
		TLSClientConfig: &tls.Config{ServerName: parsed.Hostname()},
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport,
		Timeout:   10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	request, err := http.NewRequest(http.MethodGet, parsed.String(), nil)
	if err != nil {
		return false
	}
	request.Header.Set("Range", "bytes=0-1023")
	response, err := client.Do(request)
	if err != nil {
		return false
	}
	defer response.Body.Close()
	return response.StatusCode >= 200 && response.StatusCode < 400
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
