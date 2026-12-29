package handler

import (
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

func TestProxyChargeHeaderUsesLocalBillingNotUpstream(t *testing.T) {
	for _, tc := range []struct {
		name    string
		role    string
		um      string
		cost    int64
		status  int
		want    string
		balance int64
	}{
		{"paid", "user", "um-byok", 100, 200, "1", 900},
		{"free", "user", "um-byok", 0, 200, "0", 1000},
		{"admin-channel", "admin", "", 100, 200, "0", 1000},
		{"upstream-failed-refunded", "user", "um-byok", 100, 500, "0", 1000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newProxyAuthHarness(t)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("X-Canvas-Platform-Charged", "spoofed")
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, "data: answer\n\n")
			}))
			defer upstream.Close()
			if err := h.db.Model(&model.Channel{}).Where("id = ?", "ch-byok").Update("base_url", upstream.URL).Error; err != nil {
				t.Fatal(err)
			}
			if err := h.db.Model(&model.UserModel{}).Where("id = ?", "um-byok").Update("credit_cost", tc.cost).Error; err != nil {
				t.Fatal(err)
			}
			w := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(w)
			c.Request = httptest.NewRequest(http.MethodPost, "/api/ai-proxy?credential=cred-byok&um="+tc.um+"&url="+url.QueryEscape(upstream.URL+"/v1/responses"), strings.NewReader(`{"model":"img-model","input":"hello","stream":true}`))
			c.Request.Header.Set("Content-Type", "application/json")
			c.Set("session", &auth.Session{ID: "u-byok", Role: tc.role})
			h.handler.Forward(c)
			if w.Code != tc.status || w.Header().Get("X-Canvas-Platform-Charged") != tc.want {
				t.Fatalf("status=%d charged=%q body=%s", w.Code, w.Header().Get("X-Canvas-Platform-Charged"), w.Body.String())
			}
			var user model.User
			if err := h.db.First(&user, "id = ?", "u-byok").Error; err != nil || user.CreditBalance != tc.balance {
				t.Fatalf("balance=%d want=%d err=%v", user.CreditBalance, tc.balance, err)
			}
		})
	}
}

func TestBYOKResponseNeverReportsPlatformCharge(t *testing.T) {
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	header := http.Header{"X-Canvas-Platform-Charged": []string{"1"}}
	(&ProxyHandler{}).writeBYOKResponse(c, http.StatusOK, header, io.NopCloser(strings.NewReader("ok")), "test")
	if w.Header().Get("X-Canvas-Platform-Charged") != "0" {
		t.Fatal("BYOK must override upstream charge header")
	}
}
