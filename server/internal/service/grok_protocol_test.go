package service

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

const (
	grokSampleBody = `{"model":"grok-imagine-image-2.0","prompt":"一个美女","aspect_ratio":"9:16","resolution":"2k","quality":"medium","response_format":"url","n":1}`
	grokGenURL     = "https://api.grok.com/v1/images/generations"
	grokEditURL    = "https://api.grok.com/v1/images/edits"
)

func TestValidateGrokImageBodyGeneration(t *testing.T) {
	base := func() map[string]any {
		var payload map[string]any
		if err := json.Unmarshal([]byte(grokSampleBody), &payload); err != nil {
			t.Fatal(err)
		}
		return payload
	}
	if err := validateGrokImageBody([]byte(grokSampleBody), grokGenURL); err != nil {
		t.Fatalf("标准 Grok 文生图请求体应通过: %v", err)
	}
	if err := validateGrokImageBody([]byte(`{"model":"grok-imagine-image-2.0","prompt":"minimal"}`), grokGenURL); err != nil {
		t.Fatalf("xAI 文档中可选的 aspect_ratio/resolution/quality 省略时应通过: %v", err)
	}
	cases := []struct {
		name   string
		mutate func(map[string]any)
	}{
		{"缺少模型", func(p map[string]any) { delete(p, "model") }},
		{"缺少提示词", func(p map[string]any) { p["prompt"] = "  " }},
		{"不支持的 aspect_ratio", func(p map[string]any) { p["aspect_ratio"] = "9:21" }},
		{"像素 size 不是官方比例", func(p map[string]any) { p["size"] = "1024x1024"; p["aspect_ratio"] = "1024x1024" }},
		{"不支持的 resolution", func(p map[string]any) { p["resolution"] = "4k" }},
		{"不支持的 quality", func(p map[string]any) { p["quality"] = "high" }},
		{"不支持的 response_format", func(p map[string]any) { p["response_format"] = "b64_json" }},
		{"n 超过 1", func(p map[string]any) { p["n"] = float64(2) }},
		{"deferred 未支持", func(p map[string]any) { p["deferred"] = true }},
		{"文生图接口不应带 image", func(p map[string]any) { p["image"] = map[string]any{"url": "https://example.com/a.png"} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			payload := base()
			tc.mutate(payload)
			raw, _ := json.Marshal(payload)
			if err := validateGrokImageBody(raw, grokGenURL); !errors.Is(err, ErrJobInvalid) {
				t.Fatalf("非法请求应返回 ErrJobInvalid，实际 %v", err)
			}
		})
	}
}

func TestValidateGrokImageBodyEdit(t *testing.T) {
	base := map[string]any{"model": "grok-imagine-image-2.0", "prompt": "换成水彩风"}
	image := map[string]any{"url": "data:image/png;base64,AAAA"}
	raw := func(m map[string]any) []byte {
		data, _ := json.Marshal(m)
		return data
	}
	single := map[string]any{"model": base["model"], "prompt": base["prompt"], "image": image}
	if err := validateGrokImageBody(raw(single), grokEditURL); err != nil {
		t.Fatalf("单图 Grok 图生图请求应通过: %v", err)
	}
	fileID := map[string]any{"model": base["model"], "prompt": base["prompt"], "image": map[string]any{"file_id": "file_123"}}
	if err := validateGrokImageBody(raw(fileID), grokEditURL); err != nil {
		t.Fatalf("file_id 输入应通过: %v", err)
	}
	multi5 := map[string]any{"model": base["model"], "prompt": base["prompt"], "images": []any{image, image, image, image, image}}
	if err := validateGrokImageBody(raw(multi5), grokEditURL); err != nil {
		t.Fatalf("最多 5 张参考图应通过: %v", err)
	}
	cases := []struct {
		name string
		body map[string]any
	}{
		{"缺少输入图片", map[string]any{"model": base["model"], "prompt": base["prompt"]}},
		{"image 与 images 同时提供", map[string]any{"model": base["model"], "prompt": base["prompt"], "image": image, "images": []any{image}}},
		{"image 缺 url/file_id", map[string]any{"model": base["model"], "prompt": base["prompt"], "image": map[string]any{}}},
		{"images 为空", map[string]any{"model": base["model"], "prompt": base["prompt"], "images": []any{}}},
		{"images 超过 5 张", map[string]any{"model": base["model"], "prompt": base["prompt"], "images": []any{image, image, image, image, image, image}}},
		{"图生图 aspect_ratio 不支持", map[string]any{"model": base["model"], "prompt": base["prompt"], "image": image, "aspect_ratio": "9:21"}},
		{"图生图 n 超过 1", map[string]any{"model": base["model"], "prompt": base["prompt"], "image": image, "n": float64(2)}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := validateGrokImageBody(raw(tc.body), grokEditURL); !errors.Is(err, ErrJobInvalid) {
				t.Fatalf("非法 Grok 图生图请求应返回 ErrJobInvalid，实际 %v", err)
			}
		})
	}
	// 相同 body 不应允许直接发到文生图接口。
	if err := validateGrokImageBody(raw(single), grokGenURL); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("带 image 的请求不应允许发到 generations，实际 %v", err)
	}
}

func TestValidateGenerationProtocolTargetGrok(t *testing.T) {
	for _, target := range []string{grokGenURL, grokEditURL} {
		if err := validateGenerationProtocolTarget(GrokAPIFormat, target); err != nil {
			t.Fatalf("Grok 目标 %s 应通过: %v", target, err)
		}
	}
	for _, target := range []string{
		"https://api.grok.com/v1/images/variations",
		"https://api.grok.com/mj/submit/imagine",
		"https://api.grok.com/v1/midjourney/tasks",
		"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent",
	} {
		if err := validateGenerationProtocolTarget(GrokAPIFormat, target); !errors.Is(err, ErrJobInvalid) {
			t.Fatalf("Grok 不应允许 %s，实际 %v", target, err)
		}
	}
}

func TestParseBillingParamsGrokDocumentedRequestForms(t *testing.T) {
	cases := []struct {
		name     string
		target   string
		body     string
		wantTier string
	}{
		{
			name:     "文生图显式 2k medium",
			target:   grokGenURL,
			body:     grokSampleBody,
			wantTier: "2K|medium",
		},
		{
			name:     "文生图省略 resolution/quality 默认 1k low",
			target:   grokGenURL,
			body:     `{"model":"grok-imagine-image-2.0","prompt":"a cat"}`,
			wantTier: "1K|low",
		},
		{
			name:     "文生图 quality auto 默认 low",
			target:   grokGenURL,
			body:     `{"model":"grok-imagine-image-2.0","prompt":"a cat","resolution":"2k","quality":"auto"}`,
			wantTier: "2K|low",
		},
		{
			name:     "图生图省略 quality 默认 medium",
			target:   grokEditURL,
			body:     `{"model":"grok-imagine-image-2.0","prompt":"a cat","image":{"url":"data:image/png;base64,AAAA"},"resolution":"2k"}`,
			wantTier: "2K|medium",
		},
		{
			name:     "图生图 quality auto 默认 medium",
			target:   grokEditURL,
			body:     `{"model":"grok-imagine-image-2.0","prompt":"a cat","image":{"url":"data:image/png;base64,AAAA"},"resolution":"1k","quality":"auto"}`,
			wantTier: "1K|medium",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			params, err := ParseBillingParams(tc.target, "application/json", GrokAPIFormat, []byte(tc.body))
			if err != nil {
				t.Fatalf("Grok 请求体计费解析失败: %v", err)
			}
			if params.Model != "grok-imagine-image-2.0" || !params.ImageContext {
				t.Fatalf("模型/图片上下文解析错误: %+v", params)
			}
			if !slices.Contains(params.Qualities, tc.wantTier) {
				t.Fatalf("应解析出档位 %s，实际候选 %v", tc.wantTier, params.Qualities)
			}
		})
	}
	if _, err := ParseBillingParams(grokGenURL, "application/json", GrokAPIFormat, []byte(`{"model":"grok-imagine-image-2.0","prompt":"a cat","quality":"low","quality":"medium"}`)); err == nil {
		t.Fatal("Grok 计费归一化不得掩盖重复 quality 字段冲突")
	}
}

func TestCreateGrokTextAndImageToImageJobsBillResolvedTiers(t *testing.T) {
	db := newSettlementDB(t)
	seedBillingChain(t, db)
	must := func(err error, what string) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	}
	must(db.Model(&model.Channel{}).Where("id = ?", "ch-atomic").Update("base_url", "https://api.grok.com").Error, "更新渠道地址")
	cipher, cipherErr := crypto.NewCipher("test-secret-for-atomic-create")
	must(cipherErr, "建测试加密器")
	encryptedKey, encryptErr := cipher.Encrypt("sk-grok-test")
	must(encryptErr, "加密测试密钥")
	must(db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Updates(map[string]any{
		"api_format": "grok", "api_format_mode": "manual", "api_key_cipher": encryptedKey,
	}).Error, "设置 Grok 协议")
	must(db.Model(&model.ChannelModel{}).Where("id = ?", "cm-atomic").Update("model_name", "grok-imagine-image-2.0").Error, "更新渠道模型名")
	must(db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{
		"name": "grok-imagine-image-2.0", "credit_cost": 100, "billing_mode": "per_call",
		"price_tiers": `{"2K|medium":500,"1K|medium":80,"1K|low":30}`,
	}).Error, "配置图片档位价")
	must(db.Create(&model.User{ID: "u-grok", Username: "grokuser", PasswordHash: "x", CreditBalance: 1000}).Error, "建用户")

	svc := newAtomicCreateService(t, db)
	input := CreateGenerationJobInput{
		UserID: "u-grok", UserRole: "user", Kind: model.JobKindImage,
		Model: "grok-imagine-image-2.0", CredentialID: "cred-atomic", UserModelID: "um-atomic",
		TargetURL: grokGenURL, Method: "POST", ContentType: "application/json",
		Body: []byte(grokSampleBody), RequestParams: grokSampleBody,
	}
	view, err := svc.Create(input)
	if err != nil {
		t.Fatalf("创建 Grok 文生图任务失败: %v", err)
	}
	var job model.GenerationJob
	must(db.Where("id = ?", view.ID).First(&job).Error, "读取 Grok 文生图任务")
	if string(job.BodyBytes) != grokSampleBody {
		t.Fatalf("请求体应原样落库，实际 %s", string(job.BodyBytes))
	}
	var params map[string]any
	must(json.Unmarshal(job.RequestParams, &params), "解析 Grok request_params")
	if params["model"] != "grok-imagine-image-2.0" || params["aspect_ratio"] != "9:16" || params["resolution"] != "2k" || params["quality"] != "medium" || params["n"] != float64(1) {
		t.Fatalf("request_params 应与 Grok 文生图请求一致，实际 %v", params)
	}
	if balance := readBalance(t, db, "u-grok"); balance != 500 {
		t.Fatalf("文生图应按 2K|medium=500 分扣费，余额 %d 期望 500", balance)
	}

	editBody := `{"model":"grok-imagine-image-2.0","prompt":"把背景换成蓝色","image":{"url":"data:image/png;base64,AAAA"}}`
	editParams := `{"model":"grok-imagine-image-2.0","prompt":"把背景换成蓝色","image":{"url":"[参考图 1]"}}`
	editInput := input
	editInput.TargetURL = grokEditURL
	editInput.Body = []byte(editBody)
	editInput.RequestParams = editParams
	editView, err := svc.Create(editInput)
	if err != nil {
		t.Fatalf("创建 Grok 图生图任务失败: %v", err)
	}
	var editJob model.GenerationJob
	must(db.Where("id = ?", editView.ID).First(&editJob).Error, "读取 Grok 图生图任务")
	if editJob.TargetURL != grokEditURL || string(editJob.BodyBytes) != editBody {
		t.Fatalf("图生图应落 edits 地址并原样保存请求体，实际 url=%s body=%s", editJob.TargetURL, string(editJob.BodyBytes))
	}
	if balance := readBalance(t, db, "u-grok"); balance != 420 {
		t.Fatalf("图生图省略 quality 应按默认 1K|medium=80 分扣费，余额 %d 期望 420", balance)
	}

	// 非法 Grok 请求体必须在扣点前拒绝。
	bad := input
	bad.Body = []byte(`{"model":"grok-imagine-image-2.0","prompt":"一个美女","aspect_ratio":"9:21","resolution":"2k","quality":"medium"}`)
	if _, err := svc.Create(bad); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("不支持的 aspect_ratio 应返回 ErrJobInvalid，实际 %v", err)
	}
	missingImage := input
	missingImage.TargetURL = grokEditURL
	missingImage.Body = []byte(`{"model":"grok-imagine-image-2.0","prompt":"缺图","quality":"medium"}`)
	if _, err := svc.Create(missingImage); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("图生图缺少 image/images 应返回 ErrJobInvalid，实际 %v", err)
	}
	if balance := readBalance(t, db, "u-grok"); balance != 420 {
		t.Fatalf("非法 Grok 请求不应扣点，余额 %d", balance)
	}
	if rows := consumeRows(t, db, "u-grok"); rows != 2 {
		t.Fatalf("只应有 2 条成功消费，实际 %d", rows)
	}
}
