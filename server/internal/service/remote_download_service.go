package service

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// 远程转存的边界值，与前端既有行为保持一致。
const (
	MaxRemoteMediaBytes = 500 * 1024 * 1024
	RemoteMediaTimeout  = 600 * time.Second
	maxRemoteRedirects  = 5
)

// RemoteMediaError 带 HTTP 状态码，handler 直接据此返回。
type RemoteMediaError struct {
	Message string
	Status  int
}

func (e *RemoteMediaError) Error() string { return e.Message }

func newRemoteMediaError(message string, status int) *RemoteMediaError {
	return &RemoteMediaError{Message: message, Status: status}
}

// remoteMediaLabel 把类型转成中文，用于拼接错误提示。
func remoteMediaLabel(kind string) string {
	switch kind {
	case "image":
		return "图片"
	case "video":
		return "视频"
	case "audio":
		return "音频"
	}
	return "文件"
}

// ParseRemoteMediaURL 校验并解析外部媒体地址。
func ParseRemoteMediaURL(value string) (*url.URL, bool) {
	if value == "" || len(value) > 4096 {
		return nil, false
	}
	parsed, err := url.Parse(value)
	if err != nil {
		return nil, false
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return nil, false
	}
	if parsed.User != nil {
		return nil, false
	}
	return parsed, true
}

// RemoteMedia 是一次成功下载的结果。
type RemoteMedia struct {
	Content     []byte
	ContentType string
	FinalURL    *url.URL
}

// RemoteDownloadService 负责把远端媒体抓回本地。
//
// 这里必须防 SSRF：外部地址由用户提供，若不校验就能借服务端访问内网资源。
type RemoteDownloadService struct {
	client *http.Client
}

func NewRemoteDownloadService() *RemoteDownloadService {
	return &RemoteDownloadService{client: &http.Client{
		Timeout: RemoteMediaTimeout,
		// 重定向由下面手动处理，才能在每一跳都重新校验目标地址。
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}}
}

// Download 下载远端媒体，最多跟随 5 次重定向。
// ctx 贯穿每一次请求，任务被取消或超时时下载立即中断，不会继续占着并发槽跑完。
func (s *RemoteDownloadService) Download(ctx context.Context, initial *url.URL, kind string) (*RemoteMedia, error) {
	label := remoteMediaLabel(kind)
	accept := kind + "/*"
	if kind == "file" {
		accept = "*/*"
	}

	current := initial
	for redirects := 0; redirects <= maxRemoteRedirects; redirects++ {
		if err := assertPublicURL(current); err != nil {
			return nil, err
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, current.String(), nil)
		if err != nil {
			return nil, newRemoteMediaError(fmt.Sprintf("上游%s地址无效", label), 502)
		}
		request.Header.Set("Accept", accept)

		response, err := s.client.Do(request)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) || strings.Contains(err.Error(), "timeout") {
				return nil, newRemoteMediaError(fmt.Sprintf("上游%s下载超过 600 秒", label), 504)
			}
			return nil, newRemoteMediaError(err.Error(), 502)
		}

		location := response.Header.Get("Location")
		if isRedirectStatus(response.StatusCode) && location != "" {
			_ = response.Body.Close()
			if redirects == maxRemoteRedirects {
				return nil, newRemoteMediaError(fmt.Sprintf("%s下载重定向次数过多", label), 502)
			}
			next, err := current.Parse(location)
			if err != nil {
				return nil, newRemoteMediaError(fmt.Sprintf("%s下载重定向地址无效", label), 502)
			}
			parsed, ok := ParseRemoteMediaURL(next.String())
			if !ok {
				return nil, newRemoteMediaError(fmt.Sprintf("%s下载重定向地址无效", label), 502)
			}
			current = parsed
			continue
		}

		if response.StatusCode < 200 || response.StatusCode >= 300 {
			_ = response.Body.Close()
			return nil, newRemoteMediaError(fmt.Sprintf("上游%s下载失败（HTTP %d）", label, response.StatusCode), 502)
		}

		if response.ContentLength > MaxRemoteMediaBytes {
			_ = response.Body.Close()
			return nil, newRemoteMediaError(fmt.Sprintf("上游%s超过 500MB 限制", label), 413)
		}

		content, err := readRemoteContent(response.Body, label)
		_ = response.Body.Close()
		if err != nil {
			return nil, err
		}
		contentType := response.Header.Get("Content-Type")
		if index := strings.Index(contentType, ";"); index >= 0 {
			contentType = contentType[:index]
		}
		return &RemoteMedia{
			Content:     content,
			ContentType: strings.ToLower(strings.TrimSpace(contentType)),
			FinalURL:    current,
		}, nil
	}
	return nil, newRemoteMediaError(fmt.Sprintf("%s下载重定向次数过多", label), 502)
}

func isRedirectStatus(status int) bool {
	switch status {
	case 301, 302, 303, 307, 308:
		return true
	}
	return false
}

// readRemoteContent 边读边累计字节数，防止上游不报 Content-Length 时被灌爆内存。
func readRemoteContent(body io.Reader, label string) ([]byte, error) {
	buffer := make([]byte, 0, 64*1024)
	chunk := make([]byte, 32*1024)
	for {
		size, err := body.Read(chunk)
		if size > 0 {
			buffer = append(buffer, chunk[:size]...)
			if len(buffer) > MaxRemoteMediaBytes {
				return nil, newRemoteMediaError(fmt.Sprintf("上游%s超过 500MB 限制", label), 413)
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, newRemoteMediaError(fmt.Sprintf("上游%s下载中断: %v", label, err), 502)
		}
	}
	if len(buffer) == 0 {
		return nil, newRemoteMediaError(fmt.Sprintf("上游%s内容为空", label), 502)
	}
	return buffer, nil
}

// assertPublicURL 拒绝指向本机或内网的地址。
//
// 每次重定向后都要重新校验：否则攻击者可以让第一跳是公网、第二跳跳到 127.0.0.1。
func assertPublicURL(target *url.URL) error {
	hostname := strings.ToLower(strings.Trim(target.Hostname(), "[]"))
	if hostname == "" ||
		hostname == "localhost" ||
		strings.HasSuffix(hostname, ".localhost") ||
		strings.HasSuffix(hostname, ".local") ||
		strings.HasSuffix(hostname, ".internal") {
		return newRemoteMediaError("不允许访问本地或内网媒体地址", 403)
	}
	addresses, err := net.LookupIP(hostname)
	if err != nil || len(addresses) == 0 {
		return newRemoteMediaError("不允许访问本地或内网媒体地址", 403)
	}
	for _, address := range addresses {
		if isPrivateAddress(address) {
			return newRemoteMediaError("不允许访问本地或内网媒体地址", 403)
		}
	}
	return nil
}

// isPrivateAddress 判断是否属于回环、私有、链路本地、保留或组播网段。
func isPrivateAddress(address net.IP) bool {
	if address.IsLoopback() || address.IsPrivate() || address.IsLinkLocalUnicast() ||
		address.IsLinkLocalMulticast() || address.IsInterfaceLocalMulticast() ||
		address.IsMulticast() || address.IsUnspecified() {
		return true
	}
	if ipv4 := address.To4(); ipv4 != nil {
		a, b := int(ipv4[0]), int(ipv4[1])
		// 运营商级 NAT（100.64.0.0/10）与云厂商常用的 198.18/15 也要拒绝。
		if a == 100 && b >= 64 && b <= 127 {
			return true
		}
		if a == 198 && (b == 18 || b == 19) {
			return true
		}
		if a >= 224 {
			return true
		}
		return false
	}
	// IPv6 里还要挡住唯一本地地址（fc00::/7）与站点本地地址。
	normalized := strings.ToLower(address.String())
	return strings.HasPrefix(normalized, "fc") || strings.HasPrefix(normalized, "fd") ||
		strings.HasPrefix(normalized, "fe8") || strings.HasPrefix(normalized, "fe9") ||
		strings.HasPrefix(normalized, "fea") || strings.HasPrefix(normalized, "feb")
}
