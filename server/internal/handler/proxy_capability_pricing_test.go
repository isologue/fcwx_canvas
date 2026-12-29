package handler

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/isologue/fcwx/server/internal/auth"
	"github.com/isologue/fcwx/server/internal/model"
)

func TestProxyCapabilityPricing80(t *testing.T) {
	for _, prices := range [][2]int64{{100, 500}, {500, 100}} {
		for _, tc := range []struct {
			path, fields string
			video        bool
		}{
			{"/v1/responses", `"input":"hello"`, false},
			{"/v1/audio/speech", `"input":"hello","voice":"alloy"`, false},
			{"/v1/images/generations", `"quality":"high"`, false},
			{"/v1/videos", `"seconds":1`, true},
			{"/v1beta/models/img-model:predictLongRunning", `"parameters":{"durationSeconds":1}`, true},
		} {
			t.Run(fmt.Sprintf("%d-%d%s", prices[0], prices[1], tc.path), func(t *testing.T) {
				format := "openai"
				if strings.Contains(tc.path, ":predictLongRunning") {
					format = "gemini"
				}
				h := newProxyAuthHarnessWithFormat(t, format)
				calls := 0
				upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls++; _, _ = io.WriteString(w, "ok") }))
				defer upstream.Close()
				if err := h.db.Model(&model.Channel{}).Where("id = ?", "ch-byok").Update("base_url", upstream.URL).Error; err != nil {
					t.Fatal(err)
				}
				tiers, _ := json.Marshal(map[string]int64{"720p": prices[1]})
				if err := h.db.Model(&model.UserModel{}).Where("id = ?", "um-byok").Updates(map[string]any{"credit_cost": prices[0], "billing_mode": "per_second", "default_quality": "720p", "price_tiers": string(tiers)}).Error; err != nil {
					t.Fatal(err)
				}
				w := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(w)
				c.Request = httptest.NewRequest(http.MethodPost, "/api/ai-proxy?credential=cred-byok&um=um-byok&url="+url.QueryEscape(upstream.URL+tc.path), strings.NewReader(`{"model":"img-model",`+tc.fields+`}`))
				c.Request.Header.Set("Content-Type", "application/json")
				c.Set("session", &auth.Session{ID: "u-byok", Role: "user"})
				h.handler.Forward(c)
				if w.Code != 200 || calls != 1 {
					t.Fatalf("status=%d calls=%d body=%s", w.Code, calls, w.Body.String())
				}
				want := prices[0]
				if tc.video {
					want = prices[1]
				}
				var user model.User
				if err := h.db.First(&user, "id = ?", "u-byok").Error; err != nil || user.CreditBalance != 1000-want {
					t.Fatalf("balance=%d want=%d err=%v", user.CreditBalance, 1000-want, err)
				}
				var charges []model.CreditTransaction
				if err := h.db.Where("user_id = ?", "u-byok").Find(&charges).Error; err != nil {
					t.Fatal(err)
				}
				if len(charges) != 1 || charges[0].Amount != -want || charges[0].Type != "consume" || charges[0].Refunded {
					t.Fatalf("charges=%+v", charges)
				}
			})
		}
	}
}
