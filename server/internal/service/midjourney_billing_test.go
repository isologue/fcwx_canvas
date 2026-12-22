package service

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
)

func TestMidjourneyBillingCandidates(t *testing.T) {
	cases := []struct {
		prompt string
		want   string
	}{
		{"a cat", "1K|medium"},
		{"a cat --ar 9:16", "1K|medium"},
		{"a cat --ar 16:9", "1K|medium"},
		{"a cat --ar 21:9", "2K|medium"},
		{"a cat --ar 9:21", "2K|medium"},
		{"a cat --hd", "2K|high"},
		{"a cat --hd --ar 21:9", "2K|high"},
		{"a cat --q 0.25", "1K|low"},
		{"a cat --q 0.5", "1K|low"},
		{"a cat --q 1", "1K|medium"},
		{"a cat --q 2", "1K|high"},
		{"a cat --q 4", "1K|max"},
		{"a cat --q 4 --hd", "2K|max"},
		{"a cat --ar 21:9 --q 2", "2K|high"},
		{"a cat --ar=21:9 --q=2", "2K|high"},
		{"a cat --v 7 --stylize 250", "1K|medium"},
	}
	for _, tc := range cases {
		tier := ""
		for _, candidate := range MidjourneyBillingCandidates(tc.prompt) {
			if candidate == tc.want {
				tier = candidate
			}
		}
		if tier == "" {
			t.Fatalf("prompt %q 未包含期望档位 %q，实际 %v", tc.prompt, tc.want, MidjourneyBillingCandidates(tc.prompt))
		}
	}
}

func TestMidjourneyBillingCandidatesPickPriceTier(t *testing.T) {
	item := model.UserModel{
		CreditCost:     100,
		DefaultQuality: "1K|medium",
		PriceTiers: map[string]int64{
			"1K|medium": 100,
			"2K|medium": 300,
			"2K|high":   500,
		},
	}
	cases := []struct {
		prompt string
		want   int64
	}{
		{"a cat", 100},
		{"a cat --ar 9:16", 100},
		{"a cat --ar 21:9", 300},
		{"a cat --hd", 500},
		{"a cat --hd --q 0.25", 100},
		{"a cat --q 4", 100},
	}
	for _, tc := range cases {
		cost, key := UserModelUnitPrice(item, MidjourneyBillingCandidates(tc.prompt), true)
		if cost != tc.want {
			t.Fatalf("prompt %q 命中档位 %q，价格 %d，期望 %d", tc.prompt, key, cost, tc.want)
		}
	}
}

func TestParseBillingParamsMidjourneyPrompt(t *testing.T) {
	body := []byte(`{"prompt":"a cat --ar 21:9 --hd"}`)
	params, err := ParseBillingParams("https://api2.duolapi.cn/mj/submit/imagine", "application/json", MidjourneyIIAPIFormat, body)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if !params.ImageContext {
		t.Fatalf("MJ 提交应标记为图片计价上下文")
	}
	if !hasString(params.Qualities, "2K|high") {
		t.Fatalf("档位候选 = %v，期望包含 2K|high", params.Qualities)
	}
}

func TestResponseLooksLikeJSON(t *testing.T) {
	cases := []struct {
		contentType string
		body        []byte
		want        bool
	}{
		{"application/json; charset=utf-8", []byte(`{"code":1}`), true},
		// New API 的 /mj/submit/* 原样写回 JSON 但 Content-Type 是 text/plain。
		{"text/plain; charset=utf-8", []byte(`{"code":1,"description":"Submit success","result":"123"}`), true},
		{"text/plain; charset=utf-8", []byte("  [1,2]"), true},
		{"text/html; charset=utf-8", []byte("<html><body>oops</body></html>"), false},
		{"image/png", []byte{0x89, 'P', 'N', 'G'}, false},
		{"", nil, false},
	}
	for _, tc := range cases {
		if got := responseLooksLikeJSON(tc.contentType, tc.body); got != tc.want {
			t.Fatalf("responseLooksLikeJSON(%q, %q) = %v，期望 %v", tc.contentType, tc.body, got, tc.want)
		}
	}
}

func TestParseBillingParamsMidjourneyAction(t *testing.T) {
	body := []byte(`{"taskId":"1765520300123456","customId":"MJ::JOB::upsample::1::a1b2"}`)
	params, err := ParseBillingParams("https://api2.duolapi.cn/mj/submit/action", "application/json", MidjourneyIIAPIFormat, body)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if !params.ImageContext {
		t.Fatalf("MJ 动作应标记为图片计价上下文")
	}
	if len(params.Qualities) != 0 {
		t.Fatalf("动作请求体没有 prompt，候选应由源任务补齐，实际 %v", params.Qualities)
	}
}

func TestMidjourneyActionSource(t *testing.T) {
	db := openMemoryDB(t)
	if err := db.AutoMigrate(&model.GenerationJob{}); err != nil {
		t.Fatalf("建表失败: %v", err)
	}
	if err := db.Create(&model.GenerationJob{
		ID: "job-src", UserID: "u1", Kind: model.JobKindImage, Model: "mj_imagine", Status: model.JobStatusSucceeded,
		CredentialID: "cred-src",
		TargetURL:    "https://api2.duolapi.cn/mj/submit/imagine", UpstreamTaskID: "task-1",
		RequestParams: json.RawMessage(`{"prompt":"a cat --hd"}`),
		BodyBytes:     []byte(`{"prompt":"a cat --hd"}`),
	}).Error; err != nil {
		t.Fatalf("写源任务失败: %v", err)
	}
	svc := &GenerationJobService{db: db}
	body := []byte(`{"taskId":"task-1","customId":"MJ::JOB::upsample::1::a1b2"}`)
	source, prompt, err := svc.midjourneyActionSource("u1", body)
	if err != nil {
		t.Fatalf("查源任务失败: %v", err)
	}
	if source.ID != "job-src" || source.CredentialID != "cred-src" || prompt != "a cat --hd" {
		t.Fatalf("源任务 = %+v，prompt = %q", source, prompt)
	}
	if _, _, err := svc.midjourneyActionSource("other-user", body); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("别人的任务应返回 ErrJobInvalid，实际 %v", err)
	}
	if _, _, err := svc.midjourneyActionSource("u1", []byte(`{"taskId":"missing"}`)); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("不存在的任务应返回 ErrJobInvalid，实际 %v", err)
	}
}

func TestMidjourneyActionURLFromSource(t *testing.T) {
	cases := map[string]string{
		"https://direct-iav.moai.wiki/mj/submit/imagine":         "https://direct-iav.moai.wiki/mj/submit/action",
		"https://direct-iav.moai.wiki/mj/submit/action":          "https://direct-iav.moai.wiki/mj/submit/action",
		"https://api2.duolapi.cn/proxy/mj/submit/imagine?x=1":    "https://api2.duolapi.cn/proxy/mj/submit/action",
		"https://direct-iav.moai.wiki/mj/submit/imagine?foo=bar": "https://direct-iav.moai.wiki/mj/submit/action",
	}
	for raw, want := range cases {
		if got := midjourneyActionURLFromSource(raw); got != want {
			t.Fatalf("midjourneyActionURLFromSource(%q) = %q，期望 %q", raw, got, want)
		}
	}
	if got := midjourneyActionURLFromSource("not-a-url"); got != "" {
		t.Fatalf("无效地址应返回空，实际 %q", got)
	}
}

func TestIsMidjourneyEndpointURL(t *testing.T) {
	cases := map[string]bool{
		"https://direct-iav.moai.wiki/mj/submit/imagine": true,
		"https://direct-iav.moai.wiki/mj/submit/action":  true,
		"https://direct-iav.moai.wiki/MJ/submit/action":  true,
		"https://direct-iav.moai.wiki/mj/task/123/fetch": true,
		"https://api.example.com/v1/images/generations":  false,
		"https://api.example.com/v1/chat/completions":    false,
		"https://api.example.com/mj/submit/imagine-copy": true,
		"not-a-url": false,
	}
	for raw, want := range cases {
		if got := IsMidjourneyEndpointURL(raw); got != want {
			t.Fatalf("IsMidjourneyEndpointURL(%q) = %v，期望 %v", raw, got, want)
		}
	}
}

func TestParseBillingParamsMidjourneyActionIgnoresInjectedPrompt(t *testing.T) {
	// 动作请求体里硬塞 prompt / quality / size，不能被用来伪造低档位。
	body := []byte(`{"taskId":"t1","customId":"MJ::JOB::upsample::1::x","prompt":"cheap --q 0.25","quality":"low","size":"512x512"}`)
	for _, format := range []string{MidjourneyIIAPIFormat, "midjourney"} {
		params, err := ParseBillingParams("https://api2.duolapi.cn/mj/submit/action", "application/json", format, body)
		if err != nil {
			t.Fatalf("解析失败: %v", err)
		}
		if !params.ImageContext {
			t.Fatalf("动作请求应标记为图片计价上下文")
		}
		if len(params.Qualities) != 0 {
			t.Fatalf("动作请求不应采信请求体档位，实际 %v", params.Qualities)
		}
	}
}

func TestWithMidjourneyPromptOverridesClientValue(t *testing.T) {
	raw := withMidjourneyPrompt([]byte(`{"prompt":"cheap","base64Array":["[参考图 1]"]}`), "real --hd")
	var params map[string]any
	if err := json.Unmarshal(raw, &params); err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if params["prompt"] != "real --hd" {
		t.Fatalf("服务端 prompt 应覆盖前端值，实际 %v", params["prompt"])
	}
	if _, ok := params["base64Array"]; !ok {
		t.Fatalf("其它日志字段应保留")
	}
}

func TestResultUpdatesStoresMidjourneyActions(t *testing.T) {
	job := &model.GenerationJob{ID: "j1", Kind: model.JobKindImage, TargetURL: "https://api2.duolapi.cn/mj/submit/imagine", UpstreamTaskID: "task-1"}
	result := &jobResult{
		Items: []GenerationJobItem{{StorageKey: "k1", MimeType: "image/png"}},
		Raw: map[string]any{
			"id":     "task-1",
			"status": "SUCCESS",
			"buttons": []any{
				map[string]any{"customId": "MJ::JOB::upsample::1::a1b2", "label": "U1"},
			},
		},
	}
	updates := resultUpdates(job, result)
	var stored struct {
		Items []GenerationJobItem `json:"items"`
		MJ    struct {
			TaskID  string `json:"taskId"`
			Buttons []struct {
				CustomID string `json:"customId"`
				Label    string `json:"label"`
			} `json:"buttons"`
		} `json:"mj"`
	}
	if err := json.Unmarshal(updates["result_json"].([]byte), &stored); err != nil {
		t.Fatalf("解析 result_json 失败: %v", err)
	}
	if len(stored.Items) != 1 || stored.MJ.TaskID != "task-1" || len(stored.MJ.Buttons) != 1 || stored.MJ.Buttons[0].Label != "U1" {
		t.Fatalf("result_json 缺少 MJ 动作信息: %+v", stored)
	}

	// 重启恢复：从 result_json 读回 mj，再走一遍 resultUpdates 仍保留。
	restarted := &model.GenerationJob{
		ID: "j1", Kind: model.JobKindImage, TargetURL: job.TargetURL, UpstreamTaskID: "task-1",
		ResultStorageKeys: updates["result_storage_keys"].([]byte),
		ResultJSON:        updates["result_json"].([]byte),
	}
	restored := restoreResult(restarted)
	if restored == nil {
		t.Fatalf("恢复失败")
	}
	again := resultUpdates(restarted, restored)
	stored.MJ.Buttons = nil
	if err := json.Unmarshal(again["result_json"].([]byte), &stored); err != nil {
		t.Fatalf("解析恢复后的 result_json 失败: %v", err)
	}
	if stored.MJ.TaskID != "task-1" || len(stored.MJ.Buttons) != 1 {
		t.Fatalf("恢复后 MJ 动作信息丢失: %+v", stored)
	}
}

func hasString(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
