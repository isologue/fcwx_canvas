package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/isologue/fcwx/server/internal/auth"
)

// 旧代理入口（/api/ai-proxy）不再接受 Midjourney II 请求：动作/生成统一走生成任务，
// 否则会绕过源任务归属、回源渠道与源档位校验（可拿别人的 taskId 或伪造 model/prompt 少扣点）。
func TestProxyForwardRejectsMidjourneyEndpoints(t *testing.T) {
	gin.SetMode(gin.TestMode)
	targets := []string{
		"https://api.example.com/mj/submit/action",
		"https://api.example.com/mj/submit/imagine",
		"https://api.example.com/MJ/submit/action",
		"https://api.example.com/mj/task/123/fetch",
		"https://anymodelx.com/v1/midjourney/tasks",
		"https://anymodelx.com/v1/midjourney/tasks/task_1/actions",
	}
	for _, target := range targets {
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		body := `{"taskId":"other-user-task","customId":"MJ::JOB::upsample::1::x","model":"cheap-image","prompt":"fake --q 0.25"}`
		c.Request = httptest.NewRequest(http.MethodPost, "/api/ai-proxy?url="+url.QueryEscape(target)+"&credential=cred-x&um=um-cheap", strings.NewReader(body))
		c.Request.Header.Set("Content-Type", "application/json")
		c.Set("session", &auth.Session{ID: "u1", Role: "user"})
		// 不注入任何依赖：必须在扣点/转发之前就被拒绝，不能走到 service/wallet。
		handler := &ProxyHandler{}
		handler.Forward(c)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400; body = %s", target, w.Code, w.Body.String())
		}
		var payload struct {
			Msg string `json:"msg"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
			t.Fatalf("%s: 解析响应失败: %v; body = %s", target, err, w.Body.String())
		}
		if !strings.Contains(payload.Msg, "生成任务") {
			t.Fatalf("%s: msg = %q，期望提示改走生成任务", target, payload.Msg)
		}
	}
}
