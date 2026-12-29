package service

import (
	"encoding/json"
	"errors"
	"github.com/isologue/fcwx/server/internal/model"
	"testing"
)

func TestReview88DisplayNameAndFrozenPayment(t *testing.T) {
	for _, protocol := range []string{"midjourney_ii", "midjourney_native"} {
		for _, name := range []string{"测试模型", "模型🐟", "MJ"} {
			t.Run(protocol+"/"+name, func(t *testing.T) {
				svc := newBYOKMidjourneyService(t, 1000)
				if err := svc.db.AutoMigrate(&model.RelayKey{}); err != nil {
					t.Fatal(err)
				}
				if err := svc.db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{"name": name, "credit_cost": 500, "price_tiers": `{"2K|high":500,"mj:imagine_hd":500}`}).Error; err != nil {
					t.Fatal(err)
				}
				if err := svc.db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Update("api_format", protocol).Error; err != nil {
					t.Fatal(err)
				}
				estimateInput := EstimateMidjourneyInput{UserID: "u-atomic", UserRole: "user", UserModelID: "um-atomic", CredentialID: "cred-atomic", ModelName: "mj_imagine", Prompt: "a cat --hd"}
				quote, err := svc.EstimateMidjourneyImage(estimateInput)
				if err != nil || !quote.Byok {
					t.Fatalf("BYOK estimate=%+v err=%v", quote, err)
				}
				if err := svc.wallet.Unbind("u-atomic"); err != nil {
					t.Fatal(err)
				}
				priced, err := svc.EstimateMidjourneyImage(estimateInput)
				if err != nil || priced.Byok || priced.Points != 5 || priced.Model != name {
					t.Fatalf("platform estimate=%+v err=%v", priced, err)
				}
				input := byokMidjourneyInput(false)
				if protocol == "midjourney_native" {
					input = nativeImagineInput(`{"model":"midjourney","prompt":"a cat --hd","mode":"relax"}`)
					input.TargetURL = "https://direct-iav.moai.wiki/v1/midjourney/tasks"
				}
				before := countJobs(t, svc.db, "u-atomic")
				input.BillingConfirmation = quote
				if _, err := svc.Create(input); !errors.Is(err, ErrBillingChanged) {
					t.Fatalf("old click payment not rejected: %v", err)
				}
				if countJobs(t, svc.db, "u-atomic") != before || readBalance(t, svc.db, "u-atomic") != 1000 || consumeRows(t, svc.db, "u-atomic") != 0 {
					t.Fatal("stale confirmation had side effects")
				}
				// Same two-field object as the wire header; the localized display name is deliberately absent.
				wire, err := json.Marshal(map[string]any{"byok": priced.Byok, "points": priced.Points})
				if err != nil {
					t.Fatal(err)
				}
				var confirmed GenerationEstimateView
				if err := json.Unmarshal(wire, &confirmed); err != nil {
					t.Fatal(err)
				}
				input.BillingConfirmation = &confirmed
				job, err := svc.Create(input)
				if err != nil || job.BYOK {
					t.Fatalf("confirmed creation=%+v err=%v", job, err)
				}
				if countJobs(t, svc.db, "u-atomic") != before+1 || readBalance(t, svc.db, "u-atomic") != 500 || consumeRows(t, svc.db, "u-atomic") != 1 {
					t.Fatal("confirmed payment must charge once")
				}
				var refunds int64
				if err := svc.db.Model(&model.CreditTransaction{}).Where("user_id = ? AND type = ?", "u-atomic", model.CreditTypeRefund).Count(&refunds).Error; err != nil || refunds != 0 {
					t.Fatalf("refunds=%d err=%v", refunds, err)
				}
			})
		}
	}
}
