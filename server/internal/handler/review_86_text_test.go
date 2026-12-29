package handler

import (
	"fmt"
	"github.com/gin-gonic/gin"
	"github.com/isologue/fcwx/server/internal/auth"
	"github.com/isologue/fcwx/server/internal/model"
	"github.com/isologue/fcwx/server/internal/service"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestReview86TextPricingVersionAndCapabilities(t *testing.T) {
	for _, n := range []int{1, 3, 15} {
		for _, gemini := range []bool{false, true} {
			t.Run(fmt.Sprintf("%d/gemini=%v", n, gemini), func(t *testing.T) {
				h := newProxyAuthHarness(t)
				calls := 0
				upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls++
					if r.Header.Get("X-Canvas-Pricing-Version") != "" {
						t.Error("内部版本转发上游")
					}
					w.Header().Set("Content-Type", "text/event-stream")
					_, _ = io.WriteString(w, "data: answer\n\n")
				}))
				defer upstream.Close()
				if err := h.db.Model(&model.Channel{}).Where("id = ?", "ch-byok").Update("base_url", upstream.URL).Error; err != nil {
					t.Fatal(err)
				}
				if err := h.db.Model(&model.User{}).Where("id = ?", "u-byok").Update("credit_balance", 10000).Error; err != nil {
					t.Fatal(err)
				}
				var item model.UserModel
				if err := h.db.First(&item, "id = ?", "um-byok").Error; err != nil {
					t.Fatal(err)
				}
				old := service.UserModelPricingVersion(item)
				if err := h.db.Model(&item).Update("credit_cost", 400).Error; err != nil {
					t.Fatal(err)
				}
				path, body := "/v1/responses", `{"model":"img-model","input":"hello","stream":true}`
				if gemini {
					path, body = "/v1beta/models/img-model:streamGenerateContent", `{"contents":[{"role":"user","parts":[{"text":"hello"}]}]}`
					if err := h.db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-byok").Update("api_format", "gemini").Error; err != nil {
						t.Fatal(err)
					}
				}
				post := func(version string) *httptest.ResponseRecorder {
					w := httptest.NewRecorder()
					c, _ := gin.CreateTestContext(w)
					c.Request = httptest.NewRequest("POST", "/api/ai-proxy?credential=cred-byok&um=um-byok&url="+url.QueryEscape(upstream.URL+path), strings.NewReader(body))
					c.Request.Header.Set("Content-Type", "application/json")
					c.Request.Header.Set("X-Canvas-Pricing-Version", version)
					c.Set("session", &auth.Session{ID: "u-byok", Role: "user"})
					h.handler.Forward(c)
					return w
				}
				if w := post(old); w.Code != 412 {
					t.Fatalf("旧价: %d %s", w.Code, w.Body.String())
				}
				if calls != 0 {
					t.Fatal("拒绝仍请求上游")
				}
				if err := h.db.First(&item, "id = ?", "um-byok").Error; err != nil {
					t.Fatal(err)
				}
				version := service.UserModelPricingVersion(item)
				for i := 0; i < n; i++ {
					if w := post(version); w.Code != 200 {
						t.Fatalf("确认后: %d %s", w.Code, w.Body.String())
					}
				}
				var user model.User
				h.db.First(&user, "id = ?", "u-byok")
				var consumes int64
				h.db.Model(&model.CreditTransaction{}).Where("user_id = ? AND type = ?", "u-byok", "consume").Count(&consumes)
				if calls != n || consumes != int64(n) || user.CreditBalance != 10000-int64(n)*400 {
					t.Fatalf("calls=%d consumes=%d balance=%d", calls, consumes, user.CreditBalance)
				}
				if err := h.db.Model(&model.ChannelModel{}).Where("id = ?", "cm-byok").Update("capabilities", `["audio"]`).Error; err != nil {
					t.Fatal(err)
				}
				if w := post(version); w.Code != 403 {
					t.Fatalf("不支持文本: %d %s", w.Code, w.Body.String())
				}
				if calls != n {
					t.Fatal("错误能力仍到上游")
				}
			})
		}
	}
}
