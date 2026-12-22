package service

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// 拉取上游模型列表的超时。上游偶发慢响应，给足时间但不至于卡住后台页面。
const fetchModelsTimeout = 25 * time.Second

// minListedModel 返回模型列表里需要保留的名字。
func appendModelName(seen map[string]bool, names *[]string, raw string) {
	name := strings.TrimSpace(raw)
	// Gemini 返回的名字形如 models/gemini-3-pro-image，去掉前缀只留模型名。
	name = strings.TrimPrefix(name, "models/")
	if name == "" || seen[name] {
		return
	}
	seen[name] = true
	*names = append(*names, name)
}

// FetchModels 用某把密钥请求上游的模型列表，供管理后台挑选。
//
// 不同密钥可能暴露不同模型，所以拉取是「按密钥」而不是「按渠道」。
// 所有协议统一先走 OpenAI 兼容的 GET {base}/v1/models（Bearer 鉴权）：
// 本项目接入的都是聚合网关，AnyModelX / MJ Proxy / Gemini 兼容网关通常都提供该接口。
// 只有 Gemini 渠道在 OpenAI 兼容列表拉不到（例如直连 Google 原生接口）时，才回退到
// Gemini 原生的 /v1beta/models。
func (s *ChannelService) FetchModels(credentialID string) ([]string, error) {
	ch, credential, key, err := s.ResolveKey(credentialID)
	if err != nil {
		return nil, err
	}
	baseURL := strings.TrimSpace(ch.BaseURL)
	if baseURL == "" {
		return nil, errors.New("渠道还没有填写接口地址")
	}
	if strings.TrimSpace(key) == "" {
		return nil, errors.New("密钥还没有填写")
	}
	names, openAiErr := fetchOpenAiModels(baseURL, key)
	if openAiErr == nil && len(names) > 0 {
		return names, nil
	}
	if credential.APIFormat != "gemini" {
		return nil, openAiErr
	}
	// 直连 Gemini 原生接口（或只暴露原生列表的网关）兜底。
	fallback, geminiErr := fetchGeminiModels(baseURL, key)
	if geminiErr == nil && len(fallback) > 0 {
		return fallback, nil
	}
	if openAiErr != nil && geminiErr != nil {
		return nil, fmt.Errorf("模型列表拉取失败：OpenAI 兼容 /v1/models：%v；Gemini 原生 /v1beta/models：%v", openAiErr, geminiErr)
	}
	if openAiErr != nil {
		return nil, openAiErr
	}
	return nil, geminiErr
}

// fetchOpenAiModels 走 OpenAI 兼容的 GET {base}/v1/models，Bearer 鉴权。
func fetchOpenAiModels(baseURL, key string) ([]string, error) {
	target, err := modelsEndpoint(baseURL)
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequest(http.MethodGet, target, nil)
	if err != nil {
		return nil, fmt.Errorf("请求地址无效: %w", err)
	}
	request.Header.Set("Authorization", "Bearer "+key)
	request.Header.Set("Accept", "application/json")

	body, status, err := doModelListRequest(request)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("上游返回 %d：%s", status, truncateRunes(strings.TrimSpace(string(body)), 120))
	}

	var payload struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
		Models []struct {
			Name string `json:"name"`
		} `json:"models"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, errors.New("上游返回的不是可识别的模型列表")
	}
	seen := make(map[string]bool)
	names := make([]string, 0, len(payload.Data)+len(payload.Models))
	for _, item := range payload.Data {
		appendModelName(seen, &names, item.ID)
	}
	for _, item := range payload.Models {
		appendModelName(seen, &names, item.Name)
	}
	if len(names) == 0 {
		return nil, errors.New("上游没有返回任何模型")
	}
	sort.Strings(names)
	return names, nil
}

// fetchGeminiModels 走 Gemini 原生的 GET {base}/v1beta/models?key=...。
// 返回结构是 { models: [{ name: "models/xxx", supportedGenerationMethods: [...] }] }。
func fetchGeminiModels(baseURL, key string) ([]string, error) {
	target, err := geminiModelsEndpoint(baseURL, key)
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequest(http.MethodGet, target, nil)
	if err != nil {
		return nil, fmt.Errorf("请求地址无效: %w", err)
	}
	// Google 官方同时接受 key 查询参数和 x-goog-api-key 头，两个都带上兼容网关。
	request.Header.Set("x-goog-api-key", key)
	request.Header.Set("Accept", "application/json")

	body, status, err := doModelListRequest(request)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("上游返回 %d：%s", status, truncateRunes(strings.TrimSpace(string(body)), 120))
	}

	var payload struct {
		Models []struct {
			Name                       string   `json:"name"`
			SupportedGenerationMethods []string `json:"supportedGenerationMethods"`
		} `json:"models"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, errors.New("上游返回的不是可识别的 Gemini 模型列表")
	}
	seen := make(map[string]bool)
	names := make([]string, 0, len(payload.Models))
	for _, item := range payload.Models {
		appendModelName(seen, &names, item.Name)
	}
	if len(names) == 0 {
		return nil, errors.New("上游没有返回任何 Gemini 模型")
	}
	sort.Strings(names)
	return names, nil
}

func doModelListRequest(request *http.Request) ([]byte, int, error) {
	client := &http.Client{Timeout: fetchModelsTimeout}
	response, err := client.Do(request)
	if err != nil {
		return nil, 0, fmt.Errorf("连接上游失败: %w", err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 4<<20))
	if err != nil {
		return nil, response.StatusCode, fmt.Errorf("读取上游响应失败: %w", err)
	}
	return body, response.StatusCode, nil
}

// modelsEndpoint 按前端的拼接规则补 /v1，保证地址以 /v1 结尾。
func modelsEndpoint(baseURL string) (string, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", errors.New("接口地址必须是完整的 http(s) 地址")
	}
	path := strings.TrimRight(parsed.Path, "/")
	if !strings.HasSuffix(strings.ToLower(path), "/v1") {
		path += "/v1"
	}
	parsed.Path = path + "/models"
	parsed.RawQuery = ""
	return parsed.String(), nil
}

// geminiModelsEndpoint 生成 Gemini 原生模型列表地址：{base}/v1beta/models?key=...
// base 已经带 /v1beta 或 /v1 时先剥掉，避免拼成 /v1beta/v1beta/models。
func geminiModelsEndpoint(baseURL, key string) (string, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", errors.New("接口地址必须是完整的 http(s) 地址")
	}
	path := strings.TrimRight(parsed.Path, "/")
	lower := strings.ToLower(path)
	if strings.HasSuffix(lower, "/v1beta") || strings.HasSuffix(lower, "/v1") {
		path = path[:strings.LastIndex(path, "/")]
	}
	parsed.Path = strings.TrimRight(path, "/") + "/v1beta/models"
	query := parsed.Query()
	query.Set("key", key)
	query.Set("pageSize", "1000")
	parsed.RawQuery = query.Encode()
	return parsed.String(), nil
}
