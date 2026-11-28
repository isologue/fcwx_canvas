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

// FetchModels 用某把密钥请求上游的模型列表，供管理后台挑选。
// 不同密钥可能暴露不同模型，所以拉取是「按密钥」而不是「按渠道」。
//
// 只支持 OpenAI 兼容的 GET {baseUrl}/v1/models 形式；
// Gemini 等协议没有统一的列表接口，调用时由上游返回错误再提示管理员手填。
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
		return nil, errors.New("渠道还没有填写密钥")
	}
	target, err := modelsEndpoint(baseURL)
	if err != nil {
		return nil, err
	}

	request, err := http.NewRequest(http.MethodGet, target, nil)
	if err != nil {
		return nil, fmt.Errorf("请求地址无效: %w", err)
	}
	if credential.APIFormat == "gemini" {
		request.Header.Set("x-goog-api-key", key)
	} else {
		request.Header.Set("Authorization", "Bearer "+key)
	}
	request.Header.Set("Accept", "application/json")

	client := &http.Client{Timeout: fetchModelsTimeout}
	response, err := client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("连接上游失败: %w", err)
	}
	defer response.Body.Close()

	body, err := io.ReadAll(io.LimitReader(response.Body, 4<<20))
	if err != nil {
		return nil, fmt.Errorf("读取上游响应失败: %w", err)
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, fmt.Errorf("上游返回 %d：%s", response.StatusCode, truncateRunes(strings.TrimSpace(string(body)), 120))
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
		if name := strings.TrimSpace(item.ID); name != "" && !seen[name] {
			seen[name] = true
			names = append(names, name)
		}
	}
	for _, item := range payload.Models {
		if name := strings.TrimSpace(item.Name); name != "" && !seen[name] {
			seen[name] = true
			names = append(names, name)
		}
	}
	if len(names) == 0 {
		return nil, errors.New("上游没有返回任何模型")
	}
	sort.Strings(names)
	return names, nil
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
