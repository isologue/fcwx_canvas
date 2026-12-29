package service

import (
	"errors"
	"fmt"
	"github.com/isologue/fcwx/server/internal/crypto"
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
)

func TestReview87BillingConfirmation(t *testing.T) {
	for _, change := range []string{"unbind", "bind", "same-byok", "same-platform", "wrong-amount", "forged-free"} {
		t.Run(change, func(t *testing.T) {
			svc := newBYOKMidjourneyService(t, 1000)
			if err := svc.db.AutoMigrate(&model.RelayKey{}); err != nil {
				t.Fatal(err)
			}
			if err := svc.db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{"credit_cost": 500, "price_tiers": `{"2K|high":500}`}).Error; err != nil {
				t.Fatal(err)
			}
			var binding model.RelayBinding
			if err := svc.db.First(&binding, "id = ?", "binding-test").Error; err != nil {
				t.Fatal(err)
			}
			unbind := func() {
				if err := svc.wallet.Unbind("u-atomic"); err != nil {
					t.Fatal(err)
				}
			}
			if change == "bind" || change == "same-platform" || change == "wrong-amount" || change == "forged-free" {
				unbind()
			}
			quote, err := svc.EstimateMidjourneyImage(EstimateMidjourneyInput{UserID: "u-atomic", UserRole: "user", UserModelID: "um-atomic", CredentialID: "cred-atomic", ModelName: "mj_imagine", Prompt: "a cat --hd"})
			if err != nil {
				t.Fatal(err)
			}
			if change == "unbind" {
				unbind()
			}
			if change == "bind" {
				if err := svc.db.Create(&binding).Error; err != nil {
					t.Fatal(err)
				}
			}
			if change == "wrong-amount" {
				quote.Points = 1
			}
			if change == "forged-free" {
				quote.Byok = true
				quote.Points = 0
			}
			before := countJobs(t, svc.db, "u-atomic")
			input := byokMidjourneyInput(false)
			input.BillingConfirmation = quote
			view, err := svc.Create(input)
			success := change == "same-byok" || change == "same-platform"
			if !success {
				if !errors.Is(err, ErrBillingChanged) {
					t.Fatalf("付款变化未拒绝: %v", err)
				}
				if countJobs(t, svc.db, "u-atomic") != before || consumeRows(t, svc.db, "u-atomic") != 0 || readBalance(t, svc.db, "u-atomic") != 1000 {
					t.Fatal("拒绝后有任务或扣款")
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				wantBalance, wantRows := int64(1000), int64(0)
				if change == "same-platform" {
					wantBalance, wantRows = 500, 1
				}
				if view.BYOK != quote.Byok || countJobs(t, svc.db, "u-atomic") != before+1 || consumeRows(t, svc.db, "u-atomic") != wantRows || readBalance(t, svc.db, "u-atomic") != wantBalance {
					t.Fatal("确认一致时扣费错误")
				}
			}
			var refunds int64
			if err := svc.db.Model(&model.CreditTransaction{}).Where("user_id = ? AND type = ?", "u-atomic", model.CreditTypeRefund).Count(&refunds).Error; err != nil || refunds != 0 {
				t.Fatalf("不应靠退款补偿报价拒绝: %d %v", refunds, err)
			}
		})
	}
}

func TestReview87ConfirmedJobReplayAfterUnbind(t *testing.T) {
	svc := newBYOKMidjourneyService(t, 1000)
	if err := svc.db.AutoMigrate(&model.RelayKey{}); err != nil {
		t.Fatal(err)
	}
	if err := svc.db.AutoMigrate(&model.GenerationJobIdempotency{}, &model.GenerationJobIdempotencyWatermark{}); err != nil {
		t.Fatal(err)
	}
	input := byokMidjourneyInput(false)
	input.SubmitID = testSubmitID(0)
	input.BillingConfirmation = &GenerationEstimateView{Byok: true, Points: 0}
	first, err := svc.Create(input)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.wallet.Unbind("u-atomic"); err != nil {
		t.Fatal(err)
	}
	replay, err := svc.Create(input)
	if err != nil || replay.ID != first.ID || !replay.BYOK || consumeRows(t, svc.db, "u-atomic") != 0 || readBalance(t, svc.db, "u-atomic") != 1000 {
		t.Fatalf("同号重放不应重新决定付款: %+v %v", replay, err)
	}
}

func TestReview87VideoTierSQL(t *testing.T) {
	for _, tc := range []struct {
		size, tier string
		cost       int64
	}{{"1376x768", "768", 1800}, {"2K", "2K", 4800}} {
		t.Run(tc.tier, func(t *testing.T) {
			svc, db := newIdempotentCreateService(t)
			cipher, _ := crypto.NewCipher("test-secret-for-atomic-create")
			key, _ := cipher.Encrypt("test")
			if err := db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Updates(map[string]any{"api_format": "minimax", "api_format_mode": "manual", "api_key_cipher": key}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{"billing_mode": "per_second", "price_tiers": `{"768p":300,"2K":800}`}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.User{}).Where("id = ?", "u-atomic").Update("credit_balance", 10000).Error; err != nil {
				t.Fatal(err)
			}
			var userModel model.UserModel
			if err := db.First(&userModel, "id = ?", "um-atomic").Error; err != nil {
				t.Fatal(err)
			}
			input := idempotentInput(testSubmitID(0))
			input.Kind = "video"
			input.PricingVersion = UserModelPricingVersion(userModel)
			input.TargetURL = "https://example.com/v1/videos"
			input.Body = []byte(fmt.Sprintf(`{"model":"test-model","prompt":"original","size":%q,"duration":6,"seconds":"6","resolution":%q}`, tc.size, tc.tier))
			first, err := svc.Create(input)
			if err != nil {
				t.Fatal(err)
			}
			replay, err := svc.Create(input)
			if err != nil || replay.ID != first.ID || countJobs(t, db, "u-atomic") != 1 || consumeRows(t, db, "u-atomic") != 1 || readBalance(t, db, "u-atomic") != 10000-tc.cost {
				t.Fatalf("档位扣款/重放错误: %v balance=%d", err, readBalance(t, db, "u-atomic"))
			}
		})
	}
}
