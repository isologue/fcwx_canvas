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

// 托管密钥占位符。前端脚本里仍按惯例写 Authorization: Bearer ${apiKey}，
// 但注入给脚本的 apiKey 是这个占位符，真正的密钥只存在于服务端。
const ManagedKeyPlaceholder = "__CANVAS_MANAGED_KEY__"

var (
	ErrUpstreamNotAllowed = errors.New("上游地址不在渠道允许范围内")
	ErrUpstreamFailed     = errors.New("上游请求失败")
)

// ProxyService 承担 AI 请求的服务端转发：持有密钥、校验目标地址、透传响应。
type ProxyService struct {
	channels *ChannelService
	client   *http.Client
}

func NewProxyService(channels *ChannelService) *ProxyService {
	return &ProxyService{
		channels: channels,
		client: &http.Client{
			// 视频类任务轮询可能较慢，这里不设整体超时，改用 Transport 级别的细粒度控制。
			Transport: &http.Transport{
				Proxy: http.ProxyFromEnvironment,
				// 建连超时：避免目标地址不可达时把 goroutine 挂死。
				DialContext:           (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
				MaxIdleConns:          100,
				IdleConnTimeout:       90 * time.Second,
				TLSHandshakeTimeout:   15 * time.Second,
				ExpectContinueTimeout: 1 * time.Second,
				// 关闭自动压缩，避免解压后 content-encoding 与 body 不一致。
				DisableCompression: true,
			},
			// 不自动跟随重定向，由调用方决定，便于逐跳校验目标地址。
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

// ProxyRequest 描述一次转发。
type ProxyRequest struct {
	// CredentialID 是渠道下的某把密钥（接入点），服务端据此注入真实密钥与协议。
	CredentialID string
	TargetURL    string
	Method       string
	Header       http.Header
	Body         io.Reader
	// Context 为空时用 Background。生成任务传入带超时的 ctx，
	// 这样执行上限到点能真正中断已经发出的上游请求，不会把并发槽永久占住。
	Context context.Context
	// UserIsAdmin 允许访问任意 https 地址；普通用户只能访问渠道 baseUrl 之下的地址。
	UserIsAdmin bool
	// OverrideKey 不为空时用它替代渠道密钥（用户绑定 MOAI 后的 BYOK 路径）。
	OverrideKey string
}

// ProxyResponse 是转发结果，Body 由调用方负责关闭。
type ProxyResponse struct {
	Status int
	Header http.Header
	Body   io.ReadCloser
}

// CredentialKey 返回渠道密钥明文，仅供服务端核实托管渠道自己的结果资源使用。
func (s *ProxyService) CredentialKey(credentialID string) (string, error) {
	if credentialID == "" {
		return "", ErrCredentialNotFound
	}
	_, _, plain, err := s.channels.ResolveKey(credentialID)
	return plain, err
}

// CredentialAPIFormat 返回某把密钥配置的协议，供计费参数识别使用。
func (s *ProxyService) CredentialAPIFormat(credentialID string) (string, error) {
	if credentialID == "" {
		return "", ErrCredentialNotFound
	}
	_, credential, _, err := s.channels.ResolveKey(credentialID)
	if err != nil {
		return "", err
	}
	return credential.APIFormat, nil
}

// Do 执行转发：解析渠道密钥、校验地址、注入鉴权头后请求上游。
func (s *ProxyService) Do(req ProxyRequest) (*ProxyResponse, error) {
	target, err := url.Parse(strings.TrimSpace(req.TargetURL))
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") {
		return nil, fmt.Errorf("%w: URL 格式错误", ErrUpstreamNotAllowed)
	}
	if target.User != nil {
		return nil, fmt.Errorf("%w: 不允许携带账号信息", ErrUpstreamNotAllowed)
	}

	var (
		channelBase string
		apiKey      string
		apiFormat   string
	)
	if req.CredentialID != "" {
		channel, credential, plain, err := s.channels.ResolveKey(req.CredentialID)
		if err != nil {
			return nil, err
		}
		channelBase = channel.BaseURL
		apiKey = plain
		apiFormat = credential.APIFormat
		if req.OverrideKey != "" {
			apiKey = req.OverrideKey
		}
	}

	// 普通用户只能访问渠道自身 baseUrl 之下的地址，防止把服务器当成任意请求跳板。
	if !req.UserIsAdmin {
		if channelBase == "" {
			return nil, fmt.Errorf("%w: 缺少渠道", ErrUpstreamNotAllowed)
		}
		if !urlUnderBase(target, channelBase) {
			return nil, fmt.Errorf("%w: 目标 %s 不属于渠道 %s", ErrUpstreamNotAllowed, target.Host, channelBase)
		}
	}

	reqCtx := req.Context
	if reqCtx == nil {
		reqCtx = context.Background()
	}
	upstreamReq, err := http.NewRequestWithContext(reqCtx, req.Method, target.String(), req.Body)
	if err != nil {
		return nil, err
	}
	upstreamReq.Header = sanitizeRequestHeader(req.Header)
	if upstreamReq.Header.Get("Content-Type") == "" && req.Body != nil {
		upstreamReq.Header.Set("Content-Type", "application/json")
	}

	// 关键：把占位符或缺失的鉴权头换成服务端持有的真实密钥。
	if apiKey != "" {
		applyAuth(upstreamReq.Header, apiKey, apiFormat)
	}

	resp, err := s.client.Do(upstreamReq)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUpstreamFailed, err)
	}

	return &ProxyResponse{Status: resp.StatusCode, Header: resp.Header, Body: resp.Body}, nil
}

// applyAuth 用真实密钥覆盖前端传来的鉴权头。
// Gemini 用 x-goog-api-key，其余走标准 Authorization: Bearer。
func applyAuth(header http.Header, apiKey, apiFormat string) {
	authorization := header.Get("Authorization")
	// 只有占位符、空值或前端自带的旧密钥才覆盖；若上游需要自定义鉴权则尊重原值。
	if authorization == "" || strings.Contains(authorization, ManagedKeyPlaceholder) || strings.HasPrefix(authorization, "Bearer ") {
		header.Del("Authorization")
		if apiFormat == "gemini" {
			header.Del("x-goog-api-key")
			header.Set("x-goog-api-key", apiKey)
		} else {
			header.Set("Authorization", "Bearer "+apiKey)
		}
	}
	if header.Get("x-goog-api-key") != "" && strings.Contains(header.Get("x-goog-api-key"), ManagedKeyPlaceholder) {
		header.Set("x-goog-api-key", apiKey)
	}
}

var blockedRequestHeaders = map[string]bool{
	"x-canvas-pricing-version":      true,
	"x-canvas-billing-confirmation": true,
	"accept-encoding":               true, "connection": true, "content-length": true,
	"cookie": true, "host": true, "origin": true, "priority": true,
	"referer": true, "transfer-encoding": true,
}

var blockedResponseHeaders = map[string]bool{
	"connection": true, "content-encoding": true, "content-length": true,
	"set-cookie": true, "set-cookie2": true, "transfer-encoding": true,
}

func sanitizeRequestHeader(source http.Header) http.Header {
	out := make(http.Header, len(source))
	for key, values := range source {
		lower := strings.ToLower(key)
		if blockedRequestHeaders[lower] || strings.HasPrefix(lower, "sec-") || strings.HasPrefix(lower, "x-forwarded-") {
			continue
		}
		for _, value := range values {
			out.Add(key, value)
		}
	}
	return out
}

// SanitizeResponseHeader 去掉逐跳头和 cookie，避免把上游会话泄漏给浏览器。
func SanitizeResponseHeader(source http.Header) http.Header {
	out := make(http.Header, len(source))
	for key, values := range source {
		if blockedResponseHeaders[strings.ToLower(key)] {
			continue
		}
		for _, value := range values {
			out.Add(key, value)
		}
	}
	return out
}

func urlUnderBase(target *url.URL, rawBase string) bool {
	base, err := url.Parse(strings.TrimSpace(rawBase))
	if err != nil || base.Host == "" {
		return false
	}
	if target.Scheme != base.Scheme || target.Host != base.Host {
		return false
	}
	basePath := strings.TrimRight(base.Path, "/")
	if basePath == "" {
		return true
	}
	return target.Path == basePath || strings.HasPrefix(target.Path, basePath+"/")
}
