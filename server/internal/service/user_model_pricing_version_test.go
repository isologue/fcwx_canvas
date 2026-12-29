package service

import (
	"bytes"
	"errors"
	"fmt"
	"mime/multipart"
	"testing"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

func TestPricingVersion84TracksAllPriceFields(t *testing.T) {
	item := model.UserModel{CreditCost: 100, BillingMode: "per_call", PriceTiers: map[string]int64{"2K|high": 100}}
	version := UserModelPricingVersion(item)
	for _, change := range []func(*model.UserModel){
		func(m *model.UserModel) { m.CreditCost = 400 },
		func(m *model.UserModel) { m.BillingMode = "per_second" },
		func(m *model.UserModel) { m.PriceTiers = map[string]int64{"2K|high": 400} },
		func(m *model.UserModel) { m.DefaultQuality = "720p" },
		func(m *model.UserModel) { m.MJFastMultiplierBps = 30000 },
	} {
		copy := item
		change(&copy)
		if UserModelPricingVersion(copy) == version {
			t.Fatal("调价没有改变版本")
		}
	}
	item.Name = "renamed"
	if UserModelPricingVersion(item) != version {
		t.Fatal("非计价字段不应改变版本")
	}
}

func TestPricingVersion84DoesNotChargeBYOKOrAdminDebug(t *testing.T) {
	for _, byok := range []bool{false, true} {
		t.Run(fmt.Sprint("byok=", byok), func(t *testing.T) {
			svc, db := newIdempotentCreateService(t)
			input := ChargeForGenerationInput{UserID: "u-atomic", Role: "admin", CredentialID: "cred-atomic", ModelName: "test-model", PricingVersion: "stale", Seconds: 1, BillableWrite: true, RequestID: "pricing84-free"}
			if byok {
				input.Role, input.UserModelID, input.SkipCharge = "user", "um-atomic", true
			}
			result, err := svc.credits.ChargeForGeneration(input)
			if err != nil || !result.Skipped || consumeRows(t, db, "u-atomic") != 0 || readBalance(t, db, "u-atomic") != 500 {
				t.Fatalf("免费路径被调价拦截或扣款: %+v %v", result, err)
			}
		})
	}
}

func TestPricingVersion84CreateRejectsChangedPriceAndReplaysOriginal(t *testing.T) {
	for _, form := range []bool{false, true} {
		t.Run(fmt.Sprint("multipart=", form), func(t *testing.T) {
			svc, db := newIdempotentCreateService(t)
			cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
			if err != nil {
				t.Fatal(err)
			}
			key, err := cipher.Encrypt("test")
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Updates(map[string]any{"api_format": "openai", "api_format_mode": "manual", "api_key_cipher": key}).Error; err != nil {
				t.Fatal(err)
			}
			var item model.UserModel
			if err := db.First(&item, "id = ?", "um-atomic").Error; err != nil {
				t.Fatal(err)
			}
			old := UserModelPricingVersion(item)
			input := idempotentInput(testSubmitID(0) + "-pricing84")
			input.PricingVersion = old
			input.TargetURL = "https://example.com/v1/images/generations"
			input.Body = []byte(`{"model":"test-model","prompt":"price84","size":"1824x1024","quality":"high","n":1}`)
			if form {
				input.TargetURL = "https://example.com/v1/images/edits"
				var body bytes.Buffer
				w := multipart.NewWriter(&body)
				for k, v := range map[string]string{"model": "test-model", "prompt": "price84", "size": "1824x1024", "quality": "high", "n": "1"} {
					if err := w.WriteField(k, v); err != nil {
						t.Fatal(err)
					}
				}
				part, err := w.CreateFormFile("image", "ref.png")
				if err != nil {
					t.Fatal(err)
				}
				if _, err := part.Write([]byte("reference84")); err != nil {
					t.Fatal(err)
				}
				if err := w.Close(); err != nil {
					t.Fatal(err)
				}
				input.ContentType, input.Body = w.FormDataContentType(), body.Bytes()
			}
			// 预检后调价：真实事务必须拒绝，不写任务、消费或幂等占位。
			if err := db.Model(&item).Update("price_tiers", `{"2K|high":400}`).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := svc.Create(input); !errors.Is(err, ErrPricingChanged) {
				t.Fatalf("want pricing rejection, got %v", err)
			}
			if countJobs(t, db, "u-atomic") != 0 || consumeRows(t, db, "u-atomic") != 0 || readBalance(t, db, "u-atomic") != 500 {
				t.Fatal("调价拒绝留下了任务或扣款")
			}
			models := NewUserModelService(db)
			candidates, err := models.ResolveCandidates(item.ID)
			if err != nil || len(candidates) != 1 {
				t.Fatalf("candidates: %+v %v", candidates, err)
			}
			pricing := candidates[0].Pricing
			if pricing == nil || pricing.PriceTiers["2K|high"] != 4 || pricing.PricingVersion == old {
				t.Fatalf("预检未返回最新价格: %+v", pricing)
			}
			if err := db.First(&item, "id = ?", item.ID).Error; err != nil {
				t.Fatal(err)
			}
			if UserModelPricingVersion(item) != pricing.PricingVersion {
				t.Fatal("候选版本与数据库不一致")
			}
			input.PricingVersion = pricing.PricingVersion
			remove := injectGenerationJobCreateError(t, db, 1)
			if _, err := svc.Create(input); err == nil {
				t.Fatal("注入入队失败无效")
			}
			remove()
			if consumeRows(t, db, "u-atomic") != 0 || readBalance(t, db, "u-atomic") != 500 {
				t.Fatal("入队失败未回滚")
			}
			job, err := svc.Create(input)
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&item).Update("credit_cost", 999).Error; err != nil {
				t.Fatal(err)
			}
			for _, version := range []string{old, pricing.PricingVersion, "different-current-price"} {
				input.PricingVersion = version
				replay, err := svc.Create(input)
				if err != nil || replay.ID != job.ID {
					t.Fatalf("调价影响已受理重放: %+v %v", replay, err)
				}
			}
			var charge model.CreditTransaction
			if err := db.Where("user_id = ? AND type = ?", "u-atomic", "consume").First(&charge).Error; err != nil {
				t.Fatal(err)
			}
			if countJobs(t, db, "u-atomic") != 1 || consumeRows(t, db, "u-atomic") != 1 || readBalance(t, db, "u-atomic") != 100 || charge.Amount != -400 || charge.Refunded || charge.SettledSuccess {
				t.Fatalf("新价扣款/重放错误: %+v", charge)
			}
		})
	}
}
