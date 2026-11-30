package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// MoaiClient 访问 MOAI（New API）管理接口：余额、分组、模型价格、API Key 管理。
// 只由服务端调用，访问令牌不会下发前端。
type MoaiClient struct {
	settings *RelaySettingsService
	client   *http.Client
}

func NewMoaiClient(settings *RelaySettingsService) *MoaiClient {
	return &MoaiClient{
		settings: settings,
		client:   &http.Client{Timeout: 20 * time.Second},
	}
}

// BaseURL 每次读取管理员配置，后台改地址后无需重启。
func (c *MoaiClient) BaseURL() string {
	return c.settings.Get().BaseURL
}

type MoaiUser struct {
	ID          int64  `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
	Group       string `json:"group"`
	Quota       int64  `json:"quota"`
	UsedQuota   int64  `json:"used_quota"`
}

type MoaiGroup struct {
	Name  string  `json:"name"`
	Ratio float64 `json:"ratio"`
	Desc  string  `json:"desc"`
}

type MoaiStatus struct {
	QuotaPerUnit     int64  `json:"quota_per_unit"`
	QuotaDisplayType string `json:"quota_display_type"`
}

type MoaiUsageLog struct {
	ID        int64  `json:"id"`
	CreatedAt int64  `json:"created_at"`
	Type      int    `json:"type"`
	Content   string `json:"content"`
	TokenName string `json:"token_name"`
	ModelName string `json:"model_name"`
	Quota     int64  `json:"quota"`
	UseTime   int64  `json:"use_time"`
}

type MoaiPricing struct {
	ModelName string   `json:"model_name"`
	Price     float64  `json:"model_price"`
	Ratio     float64  `json:"model_ratio"`
	Groups    []string `json:"enable_groups"`
}

type moaiToken struct {
	ID          int64  `json:"id"`
	Name        string `json:"name"`
	Group       string `json:"group"`
	CreatedTime int64  `json:"created_time"`
}

type moaiEnvelope struct {
	Success bool            `json:"success"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

// Validate 校验访问令牌并汇总用户信息、可用分组、站点额度单位。
func (c *MoaiClient) Validate(token string) (MoaiUser, []MoaiGroup, MoaiStatus, error) {
	var user MoaiUser
	if err := c.getJSON(token, "/api/user/self", &user); err != nil {
		return user, nil, MoaiStatus{}, err
	}
	groups, err := c.Groups(token)
	if err != nil {
		return user, nil, MoaiStatus{}, err
	}
	status := MoaiStatus{QuotaPerUnit: 500000, QuotaDisplayType: "USD"}
	_ = c.getJSON("", "/api/status", &status)
	if status.QuotaPerUnit <= 0 {
		status.QuotaPerUnit = 500000
	}
	return user, groups, status, nil
}

// Groups 读取账号可用的分组；键是分组名称。
func (c *MoaiClient) Groups(token string) ([]MoaiGroup, error) {
	var raw map[string]struct {
		Ratio float64 `json:"ratio"`
		Desc  string  `json:"desc"`
	}
	if err := c.getJSON(token, "/api/user/self/groups", &raw); err != nil {
		return nil, err
	}
	out := make([]MoaiGroup, 0, len(raw))
	for name, item := range raw {
		out = append(out, MoaiGroup{Name: name, Ratio: item.Ratio, Desc: item.Desc})
	}
	// map 顺序不稳定，固定按名称排序，方便前端展示与自动选组。
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if out[j].Name < out[i].Name {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out, nil
}

// Pricing 读取公开的模型价格表，用于自动模式选择分组。
func (c *MoaiClient) Pricing() ([]MoaiPricing, error) {
	var rows []MoaiPricing
	if err := c.getJSON("", "/api/pricing", &rows); err != nil {
		return nil, err
	}
	return rows, nil
}

// UsageLogs 读取账号自己的调用日志，用于钱包里的「MOAI 用量」。
func (c *MoaiClient) UsageLogs(accessToken string, page, size int, start, end int64) ([]MoaiUsageLog, int64, error) {
	var result struct {
		Items []MoaiUsageLog `json:"items"`
		Total int64          `json:"total"`
	}
	path := fmt.Sprintf("/api/log/self?p=%d&size=%d", page, size)
	if start > 0 && end > start {
		// MOAI 日志接口支持时间范围过滤（秒级时间戳），用于只取当天记录。
		path += fmt.Sprintf("&start_timestamp=%d&end_timestamp=%d", start, end)
	}
	if err := c.getJSON(accessToken, path, &result); err != nil {
		return nil, 0, err
	}
	return result.Items, result.Total, nil
}

// CreateToken 在用户账号下建一把不限额度、不过期的 API Key，返回 MOAI 的 token id。
func (c *MoaiClient) CreateToken(accessToken, name, group string) (int64, error) {
	payload := map[string]any{
		"name":                 name,
		"group":                group,
		"remain_quota":         0,
		"expired_time":         -1,
		"unlimited_quota":      true,
		"model_limits_enabled": false,
		"model_limits":         "",
		"allow_ips":            "",
	}
	if err := c.postJSON(accessToken, "/api/token/", payload, nil); err != nil {
		return 0, err
	}
	tokens, err := c.listTokens(accessToken)
	if err != nil {
		return 0, err
	}
	var latest moaiToken
	found := false
	for _, item := range tokens {
		if item.Name != name {
			continue
		}
		if !found || item.ID > latest.ID {
			latest, found = item, true
		}
	}
	if !found {
		return 0, errors.New("创建 API Key 后未在令牌列表里找到它")
	}
	return latest.ID, nil
}

// RevealKey 取回完整 API Key（列表和详情里只有掩码）。
func (c *MoaiClient) RevealKey(accessToken string, tokenID int64) (string, error) {
	var result struct {
		Key string `json:"key"`
	}
	if err := c.postJSON(accessToken, fmt.Sprintf("/api/token/%d/key", tokenID), nil, &result); err != nil {
		return "", err
	}
	if strings.TrimSpace(result.Key) == "" {
		return "", errors.New("MOAI 没有返回完整 API Key")
	}
	return strings.TrimSpace(result.Key), nil
}

// DeleteToken 删除我们创建的 API Key；解绑或重建时调用。
func (c *MoaiClient) DeleteToken(accessToken string, tokenID int64) error {
	return c.request(accessToken, http.MethodDelete, fmt.Sprintf("/api/token/%d", tokenID), nil, nil)
}

func (c *MoaiClient) listTokens(accessToken string) ([]moaiToken, error) {
	var result struct {
		Items []moaiToken `json:"items"`
	}
	if err := c.getJSON(accessToken, "/api/token/?p=0&size=100", &result); err != nil {
		return nil, err
	}
	return result.Items, nil
}

func (c *MoaiClient) getJSON(token, path string, out any) error {
	return c.request(token, http.MethodGet, path, nil, out)
}

func (c *MoaiClient) postJSON(token, path string, payload any, out any) error {
	var body io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		body = bytes.NewReader(raw)
	}
	return c.request(token, http.MethodPost, path, body, out)
}

func (c *MoaiClient) request(token, method, path string, body io.Reader, out any) error {
	req, err := http.NewRequestWithContext(context.Background(), method, c.BaseURL()+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return fmt.Errorf("连接 MOAI 失败: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	var envelope moaiEnvelope
	_ = json.Unmarshal(raw, &envelope)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || (len(raw) > 0 && bytes.Contains(raw, []byte(`"success":false`))) {
		message := strings.TrimSpace(envelope.Message)
		if message == "" {
			var nested struct {
				Error struct {
					Message string `json:"message"`
				} `json:"error"`
			}
			_ = json.Unmarshal(raw, &nested)
			message = nested.Error.Message
		}
		if message == "" {
			message = fmt.Sprintf("MOAI 返回 HTTP %d", resp.StatusCode)
		}
		if resp.StatusCode == http.StatusUnauthorized {
			return errors.New("访问令牌无效或已过期")
		}
		return errors.New(message)
	}
	if out == nil {
		return nil
	}
	if len(envelope.Data) == 0 || string(envelope.Data) == "null" {
		return errors.New("MOAI 返回数据为空")
	}
	if err := json.Unmarshal(envelope.Data, out); err != nil {
		return fmt.Errorf("解析 MOAI 响应失败: %w", err)
	}
	return nil
}
