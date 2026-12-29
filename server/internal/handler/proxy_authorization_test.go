package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/auth"
	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
	"github.com/isologue/fcwx/server/internal/service"
)

// BYOK 代理接口与 multipart 计费字段的 handler 级回归：
// 1) BYOK 免平台扣点，但不免用户模型启用状态与「密钥 + 模型」候选授权（写请求带无效/缺失 um 必须 403）；
// 2) multipart 重复 model 必须像 service 解析器一样拒绝，不能覆盖成最后一个值后按它计费/转发。

type proxyAuthHarness struct {
	handler *ProxyHandler
	db      *gorm.DB
}

func newProxyAuthHarness(t *testing.T) *proxyAuthHarness {
	t.Helper()
	return newProxyAuthHarnessWithFormat(t, "openai")
}

func newProxyAuthHarnessWithFormat(t *testing.T, apiFormat string) *proxyAuthHarness {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "proxy-auth.db")), &gorm.Config{})
	if err != nil {
		t.Fatalf("打开测试库失败: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("取测试库连接失败: %v", err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(
		&model.Channel{}, &model.ChannelCredential{}, &model.ChannelModel{},
		&model.UserModelGroup{}, &model.UserModel{}, &model.UserModelCandidate{},
		&model.User{}, &model.RelayBinding{}, &model.CreditTransaction{},
	); err != nil {
		t.Fatalf("建表失败: %v", err)
	}
	cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
	if err != nil {
		t.Fatalf("建 cipher 失败: %v", err)
	}
	credentialKey, err := cipher.Encrypt("sk-platform-key")
	if err != nil {
		t.Fatalf("加密平台密钥失败: %v", err)
	}
	byokToken, err := cipher.Encrypt("byok-test-token")
	if err != nil {
		t.Fatalf("加密绑定令牌失败: %v", err)
	}
	rows := []any{
		&model.Channel{ID: "ch-byok", Name: "MOAI", BaseURL: "https://direct-iav.moai.wiki", Enabled: true},
		&model.ChannelCredential{ID: "cred-byok", ChannelID: "ch-byok", Name: "主密钥", APIKeyCipher: credentialKey, APIFormat: apiFormat, Enabled: true},
		&model.ChannelModel{ID: "cm-byok", CredentialID: "cred-byok", ModelName: "img-model", Capabilities: []string{"image", "video", "audio", "text", "file"}, RelayGroup: "mj-test", Enabled: true},
		&model.UserModelGroup{ID: "g-byok", Name: "分组", Enabled: true},
		&model.UserModel{ID: "um-byok", GroupID: "g-byok", Name: "测试图片模型", Enabled: true, CreditCost: 100, BillingMode: "per_call"},
		&model.UserModelCandidate{ID: "umc-byok", UserModelID: "um-byok", ChannelModelID: "cm-byok"},
		&model.User{ID: "u-byok", Username: "byok-user", PasswordHash: "x", CreditBalance: 1000},
		&model.RelayBinding{
			ID: "binding-byok", UserID: "u-byok", BaseURL: "https://relay.moai.wiki",
			AccessTokenCipher: byokToken, Status: "active",
			GroupsJSON: json.RawMessage(`[{"name":"mj-test","ratio":1}]`),
		},
	}
	for _, row := range rows {
		if err := db.Create(row).Error; err != nil {
			t.Fatalf("写测试数据失败: %v", err)
		}
	}
	handler := &ProxyHandler{
		service: service.NewProxyService(service.NewChannelService(db, cipher)),
		credits: service.NewCreditService(db),
		wallet: service.NewWalletService(db, cipher, nil, service.NewRelaySettingsService(db, service.RelaySettings{
			BaseURL:      "https://relay.moai.wiki",
			HostPatterns: "*.moai.wiki",
		})),
	}
	route, applicable, err := handler.wallet.Plan("u-byok", "cred-byok", "img-model")
	if err != nil || !applicable || route == nil {
		t.Fatalf("测试必须真实命中 BYOK: route=%+v applicable=%v err=%v", route, applicable, err)
	}
	return &proxyAuthHarness{handler: handler, db: db}
}

func (h *proxyAuthHarness) forward(t *testing.T, target, um string, body string, contentType string) *httptest.ResponseRecorder {
	t.Helper()
	gin.SetMode(gin.TestMode)
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	query := "/api/ai-proxy?url=" + url.QueryEscape(target) + "&credential=cred-byok"
	if um != "" {
		query += "&um=" + url.QueryEscape(um)
	}
	c.Request = httptest.NewRequest(http.MethodPost, query, strings.NewReader(body))
	if contentType != "" {
		c.Request.Header.Set("Content-Type", contentType)
	}
	c.Set("session", &auth.Session{ID: "u-byok", Role: "user"})
	h.handler.Forward(c)
	return w
}

func (h *proxyAuthHarness) assertNothingCharged(t *testing.T) {
	t.Helper()
	var transactions int64
	if err := h.db.Model(&model.CreditTransaction{}).Where("user_id = ?", "u-byok").Count(&transactions).Error; err != nil {
		t.Fatal(err)
	}
	if transactions != 0 {
		t.Fatalf("被拒请求不应写点数流水，实际 %d 条", transactions)
	}
	var user model.User
	if err := h.db.Where("id = ?", "u-byok").First(&user).Error; err != nil {
		t.Fatal(err)
	}
	if user.CreditBalance != 1000 {
		t.Fatalf("被拒请求不应改变余额，实际 %d", user.CreditBalance)
	}
}

func TestProxyBYOKWriteStillRequiresUserModelAuthorization(t *testing.T) {
	const target = "https://direct-iav.moai.wiki/v1/images/generations"
	const body = `{"model":"img-model","prompt":"a cat"}`

	t.Run("missing um", func(t *testing.T) {
		h := newProxyAuthHarness(t)
		w := h.forward(t, target, "", body, "application/json")
		if w.Code != http.StatusForbidden {
			t.Fatalf("BYOK 写请求缺少 um 应 403，实际 %d: %s", w.Code, w.Body.String())
		}
		if !strings.Contains(w.Body.String(), "用户模型") {
			t.Fatalf("错误文案应说明用户模型授权问题: %s", w.Body.String())
		}
		h.assertNothingCharged(t)
	})

	t.Run("unknown um", func(t *testing.T) {
		h := newProxyAuthHarness(t)
		w := h.forward(t, target, "um-missing", body, "application/json")
		if w.Code != http.StatusForbidden {
			t.Fatalf("BYOK 写请求带无效 um 应 403，实际 %d: %s", w.Code, w.Body.String())
		}
		h.assertNothingCharged(t)
	})

	t.Run("disabled channel model is not an authorized candidate", func(t *testing.T) {
		h := newProxyAuthHarness(t)
		if err := h.db.Model(&model.ChannelModel{}).Where("id = ?", "cm-byok").Update("enabled", false).Error; err != nil {
			t.Fatal(err)
		}
		w := h.forward(t, target, "um-byok", body, "application/json")
		if w.Code != http.StatusForbidden {
			t.Fatalf("停用渠道模型应因候选校验失败 403，实际 %d: %s", w.Code, w.Body.String())
		}
		h.assertNothingCharged(t)
	})
}

func multipartRequest(t *testing.T, fields [][2]string) (*http.Request, string) {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	for _, field := range fields {
		if err := writer.WriteField(field[0], field[1]); err != nil {
			t.Fatalf("写表单字段失败: %v", err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("关闭 multipart 失败: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/ai-proxy", &buf)
	contentType := writer.FormDataContentType()
	req.Header.Set("Content-Type", contentType)
	return req, contentType
}

func TestBufferMultipartBodyRejectsDuplicateModel(t *testing.T) {
	gin.SetMode(gin.TestMode)
	t.Run("different values rejected", func(t *testing.T) {
		req, _ := multipartRequest(t, [][2]string{
			{"model", "expensive-model"}, {"model", "cheap-model"}, {"prompt", "cat"},
		})
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = req
		file, fields, err := bufferMultipartBody(c)
		if file != nil {
			_ = file.Close()
		}
		if !errors.Is(err, service.ErrBillingModelConflict) {
			t.Fatalf("重复且不一致的 model 应返回 ErrBillingModelConflict，实际 fields=%+v err=%v", fields, err)
		}
	})
	t.Run("same values accepted", func(t *testing.T) {
		req, _ := multipartRequest(t, [][2]string{
			{"model", "img-model"}, {"model", "IMG-MODEL"}, {"prompt", "cat"},
		})
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = req
		file, fields, err := bufferMultipartBody(c)
		if err != nil {
			t.Fatalf("重复相同 model 应接受: %v", err)
		}
		if file != nil {
			_ = file.Close()
		}
		if !fields.HasModel || fields.Model != "img-model" {
			t.Fatalf("应保留首个合法 model，实际 fields=%+v", fields)
		}
	})
	t.Run("empty value does not mask later value", func(t *testing.T) {
		req, _ := multipartRequest(t, [][2]string{
			{"model", ""}, {"model", "img-model"}, {"prompt", "cat"},
		})
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = req
		file, fields, err := bufferMultipartBody(c)
		if err != nil {
			t.Fatalf("空 model 后跟合法 model 应接受: %v", err)
		}
		if file != nil {
			_ = file.Close()
		}
		if fields.Model != "img-model" {
			t.Fatalf("应取非空 model，实际 %+v", fields)
		}
	})
}

func TestProxyForwardRejectsDuplicateMultipartModel(t *testing.T) {
	h := newProxyAuthHarness(t)
	req, contentType := multipartRequest(t, [][2]string{
		{"model", "expensive-model"}, {"model", "cheap-model"}, {"prompt", "cat"},
	})
	gin.SetMode(gin.TestMode)
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	query := "/api/ai-proxy?url=" + url.QueryEscape("https://direct-iav.moai.wiki/v1/images/edits") + "&credential=cred-byok&um=um-byok"
	c.Request = req
	c.Request.URL, _ = url.Parse(query)
	c.Request.Header.Set("Content-Type", contentType)
	c.Set("session", &auth.Session{ID: "u-byok", Role: "user"})
	h.handler.Forward(c)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("重复且不一致的 multipart model 应 400，实际 %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "model") {
		t.Fatalf("400 文案应说明 model 字段冲突: %s", w.Body.String())
	}
	h.assertNothingCharged(t)
}

func TestProxyForwardRejectsDuplicateJSONModel(t *testing.T) {
	h := newProxyAuthHarness(t)
	w := h.forward(t, "https://direct-iav.moai.wiki/v1/images/generations", "um-byok", `{"model":"img-model","model":"other-model","prompt":"cat"}`, "application/json")
	if w.Code != http.StatusBadRequest {
		t.Fatalf("重复且不一致的 JSON model 应 400，实际 %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "model") {
		t.Fatalf("400 文案应说明 model 字段冲突: %s", w.Body.String())
	}
	h.assertNothingCharged(t)
}

func TestProxyForwardRejectsDuplicateBillingFields(t *testing.T) {
	cases := []struct {
		name   string
		target string
		body   string
		field  string
	}{
		{
			name: "duplicate seconds", target: "https://direct-iav.moai.wiki/v1/videos",
			body: `{"model":"img-model","seconds":30,"seconds":1}`, field: "seconds",
		},
		{
			name: "duplicate size", target: "https://direct-iav.moai.wiki/v1/images/generations",
			body: `{"model":"img-model","size":"2K","size":"1K","prompt":"cat"}`, field: "size",
		},
		{
			name: "duplicate parameters.durationSeconds", target: "https://direct-iav.moai.wiki/v1/videos",
			body: `{"model":"img-model","parameters":{"durationSeconds":30,"durationSeconds":1}}`, field: "durationSeconds",
		},
		{
			name:   "duplicate Gemini imageSize",
			target: "https://direct-iav.moai.wiki/v1beta/models/img-model:generateContent",
			body:   `{"generationConfig":{"imageConfig":{"imageSize":"4K","imageSize":"2K"}}}`,
			field:  "imageSize",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newProxyAuthHarness(t)
			w := h.forward(t, tc.target, "um-byok", tc.body, "application/json")
			if w.Code != http.StatusBadRequest {
				t.Fatalf("重复且不一致的计费字段应 400，实际 %d: %s", w.Code, w.Body.String())
			}
			if !strings.Contains(w.Body.String(), tc.field) {
				t.Fatalf("400 文案应说明字段 %s 冲突: %s", tc.field, w.Body.String())
			}
			h.assertNothingCharged(t)
		})
	}
}

func TestProxyForwardRejectsCrossPathAndMalformedBillingJSON(t *testing.T) {
	cases := []struct {
		name      string
		target    string
		apiFormat string
		body      string
		want      string
	}{
		{
			name: "cross-path size", target: "https://direct-iav.moai.wiki/v1/images/generations",
			body: `{"model":"img-model","size":"2K","parameters":{"size":"1K"},"prompt":"cat"}`, want: "parameters",
		},
		{
			name: "cross-path quality", target: "https://direct-iav.moai.wiki/v1/images/generations",
			body: `{"model":"img-model","quality":"high","parameters":{"quality":"low"}}`, want: "quality",
		},
		{
			name:      "Gemini imageSize vs top-level size",
			target:    "https://direct-iav.moai.wiki/v1beta/models/img-model:generateContent",
			apiFormat: "gemini",
			body:      `{"generationConfig":{"imageConfig":{"imageSize":"4K"}},"size":"2K"}`, want: "imageSize",
		},
		{
			name: "malformed JSON trailing comma", target: "https://direct-iav.moai.wiki/v1/videos",
			body: `{"model":"img-model","seconds":1,}`, want: "格式错误",
		},
		{
			name:   "malformed JSON trailing garbage",
			target: "https://direct-iav.moai.wiki/v1/images/generations",
			body:   `{"model":"img-model","prompt":"cat"} garbage`, want: "格式错误",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			format := tc.apiFormat
			if format == "" {
				format = "openai"
			}
			h := newProxyAuthHarnessWithFormat(t, format)
			w := h.forward(t, tc.target, "um-byok", tc.body, "application/json")
			if w.Code != http.StatusBadRequest {
				t.Fatalf("应返回 400，实际 %d: %s", w.Code, w.Body.String())
			}
			if !strings.Contains(w.Body.String(), tc.want) {
				t.Fatalf("400 文案应包含 %q: %s", tc.want, w.Body.String())
			}
			h.assertNothingCharged(t)
		})
	}
}
