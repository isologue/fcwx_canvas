package service

import (
	"errors"
	"fmt"
	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
	"testing"
)

func TestReview86GeminiImageCapabilityWithoutSize(t *testing.T) {
	url := "https://example.com/v1beta/models/image-model:generateContent"
	for _, body := range []string{`{"generationConfig":{"responseModalities":["TEXT","IMAGE"]}}`, `{"generationConfig":{"imageConfig":{}}}`} {
		if got := GenerationCapability(url, false, []byte(body)); got != "image" {
			t.Fatalf("Gemini 双 Auto 错分为 %s", got)
		}
	}
	if got := GenerationCapability(url, false, []byte(`{"contents":[]}`)); got != "text" {
		t.Fatal(got)
	}
	if got := GenerationCapability("https://example.com/v1/responses", false, []byte(`{"generationConfig":{"responseModalities":["IMAGE"]}}`)); got != "text" {
		t.Fatal("OpenAI 忽略的额外字段不应改变路由能力")
	}
}

func TestReview86CandidateCapabilities(t *testing.T) {
	for _, capability := range []string{"image", "video", "audio", "file", "text"} {
		t.Run(capability, func(t *testing.T) {
			svc, db := newIdempotentCreateService(t)
			supported := "audio"
			if capability == supported {
				supported = "image"
			}
			if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm-atomic").Update("capabilities", fmt.Sprintf(`["%s"]`, supported)).Error; err != nil {
				t.Fatal(err)
			}
			for _, row := range []any{
				&model.ChannelModel{ID: "cm-second", CredentialID: "cred-atomic", ModelName: "second", Enabled: true, Capabilities: []string{capability}},
				&model.UserModelCandidate{ID: "second", UserModelID: "um-atomic", ChannelModelID: "cm-second", SortOrder: 1},
			} {
				if err := db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			models := NewUserModelService(db)
			choices, err := models.ResolveCandidates("um-atomic", capability)
			if err != nil || len(choices) != 1 || choices[0].ModelName != "second" {
				t.Fatalf("错选候选: %+v %v", choices, err)
			}
			input := ChargeForGenerationInput{Capability: capability, UserID: "u-atomic", Role: "user", UserModelID: "um-atomic", CredentialID: "cred-atomic", ModelName: "test-model", Seconds: 1, BillableWrite: true}
			if _, err := svc.credits.ChargeForGeneration(input); !errors.Is(err, ErrUserModelMismatch) {
				t.Fatalf("不支持能力仍可扣款: %v", err)
			}
			if consumeRows(t, db, "u-atomic") != 0 || readBalance(t, db, "u-atomic") != 500 {
				t.Fatal("拒绝候选仍扣款")
			}
			if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm-atomic").Update("capabilities", fmt.Sprintf(`["%s","%s"]`, supported, capability)).Error; err != nil {
				t.Fatal(err)
			}
			choices, err = models.ResolveCandidates("um-atomic", capability)
			if err != nil || len(choices) != 2 || choices[0].ModelName != "test-model" {
				t.Fatalf("多能力优先级改变: %+v %v", choices, err)
			}
			if err := db.Model(&model.ChannelModel{}).Where("id IN ?", []string{"cm-atomic", "cm-second"}).Update("enabled", false).Error; err != nil {
				t.Fatal(err)
			}
			choices, err = models.ResolveCandidates("um-atomic", capability)
			if err != nil || len(choices) != 0 {
				t.Fatalf("停用仍可用: %+v %v", choices, err)
			}
		})
	}
}

func TestReview85MediaAndLegacyMJPrices(t *testing.T) {
	for _, tc := range []struct {
		name, kind, path, body, mode string
		cost                         int64
	}{
		{"video", "video", "/v1/videos", `{"model":"test-model","duration":6,"seconds":"6","resolution":"720p","size":"1280x720"}`, "per_second", 2400},
		{"audio", "audio", "/v1/audio/speech", `{"model":"test-model","input":"hello","voice":"alloy"}`, "per_call", 400},
		{"ppt", "file", "/v1/ppt/generations", `{"model":"test-model","prompt":"hello","client_task_id":"ppt85"}`, "per_call", 400},
		{"svg", "file", "/v1/svg/generations", `{"model":"test-model","prompt":"hello","client_task_id":"svg85"}`, "per_call", 400},
		{"psd", "file", "/v1/psd/generations", `{"model":"test-model","prompt":"hello","base64_images":["test"],"client_task_id":"psd85"}`, "per_call", 400},
		{"legacy-mj", "image", "/v1/images/generations", `{"model":"test-model","prompt":"original","n":1}`, "per_call", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, db := newIdempotentCreateService(t)
			cipher, _ := crypto.NewCipher("test-secret-for-atomic-create")
			key, _ := cipher.Encrypt("test")
			format := "openai"
			if tc.name == "legacy-mj" {
				format = "midjourney"
			}
			if err := db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Updates(map[string]any{"api_format": format, "api_format_mode": "manual", "api_key_cipher": key}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{"billing_mode": tc.mode, "price_tiers": `{"720p":100,"2K|high":100}`}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.User{}).Where("id = ?", "u-atomic").Update("credit_balance", 3000).Error; err != nil {
				t.Fatal(err)
			}
			var item model.UserModel
			if err := db.First(&item, "id = ?", "um-atomic").Error; err != nil {
				t.Fatal(err)
			}
			in := idempotentInput(testSubmitID(0))
			in.Kind = tc.kind
			in.TargetURL = "https://example.com" + tc.path
			in.Body = []byte(tc.body)
			in.PricingVersion = UserModelPricingVersion(item)
			if err := db.Model(&item).Updates(map[string]any{"credit_cost": 400, "price_tiers": `{"720p":400,"2K|high":100}`}).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := svc.Create(in); !errors.Is(err, ErrPricingChanged) {
				t.Fatalf("旧价未拒绝: %v", err)
			}
			if countJobs(t, db, "u-atomic") != 0 || consumeRows(t, db, "u-atomic") != 0 || readBalance(t, db, "u-atomic") != 3000 {
				t.Fatal("拒绝仍消费")
			}
			if err := db.First(&item, "id = ?", "um-atomic").Error; err != nil {
				t.Fatal(err)
			}
			in.PricingVersion = UserModelPricingVersion(item)
			job, err := svc.Create(in)
			if err != nil {
				t.Fatal(err)
			}
			replay, err := svc.Create(in)
			if err != nil || job.ID != replay.ID {
				t.Fatalf("重放错误: %v", err)
			}
			count := int64(1)
			if tc.name == "legacy-mj" {
				count = 4
				for n := int64(1); n < count; n++ {
					in.SubmitID = fmt.Sprintf("%s-%d", testSubmitID(0), n)
					if _, err := svc.Create(in); err != nil {
						t.Fatal(err)
					}
				}
			}
			if countJobs(t, db, "u-atomic") != count || consumeRows(t, db, "u-atomic") != count || readBalance(t, db, "u-atomic") != 3000-count*tc.cost {
				t.Fatalf("余额/流水错误: %d", readBalance(t, db, "u-atomic"))
			}
		})
	}
}
