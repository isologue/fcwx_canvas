package service

import (
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
)

// 对照前端 82-P1-1 的最终两个 POST：图片 4 点、语音 1 点，每个提交号只记一笔消费。
func TestMixedGroupPricing82(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	if err := db.Model(&model.User{}).Where("id = ?", "u-atomic").Update("credit_balance", 600).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Update("price_tiers", `{"2K|high":400}`).Error; err != nil {
		t.Fatal(err)
	}
	for i, tc := range []struct {
		kind, path, body string
		balance          int64
	}{
		{"image", "/v1/images/generations", `{"model":"test-model","prompt":"draw","size":"1824x1024","quality":"high","n":1}`, 200},
		{"audio", "/v1/audio/speech", `{"model":"test-model","input":"original","voice":"alloy"}`, 100},
	} {
		in := idempotentInput(testSubmitID(0) + "-" + tc.kind)
		in.Kind, in.TargetURL, in.Body = tc.kind, "https://example.com"+tc.path, []byte(tc.body)
		job, err := svc.Create(in)
		if err != nil {
			t.Fatal(err)
		}
		replay, err := svc.Create(in)
		if err != nil || replay.ID != job.ID {
			t.Fatalf("幂等重放: job=%+v err=%v", replay, err)
		}
		if readBalance(t, db, "u-atomic") != tc.balance || countJobs(t, db, "u-atomic") != int64(i+1) || consumeRows(t, db, "u-atomic") != int64(i+1) {
			t.Fatalf("%s: balance=%d jobs=%d consumes=%d", tc.kind, readBalance(t, db, "u-atomic"), countJobs(t, db, "u-atomic"), consumeRows(t, db, "u-atomic"))
		}
		var stored model.GenerationJob
		if err := db.First(&stored, "id = ?", job.ID).Error; err != nil {
			t.Fatal(err)
		}
		var charge model.CreditTransaction
		if err := db.Where("request_id = ? AND type = ?", stored.ChargeRequestID, model.CreditTypeConsume).First(&charge).Error; err != nil {
			t.Fatal(err)
		}
		want := int64(-100)
		if tc.kind == "image" {
			want = -400
		}
		if stored.Status != model.JobStatusQueued || charge.Amount != want || charge.Refunded || charge.SettledSuccess {
			t.Fatalf("任务或消费异常: job=%+v charge=%+v", stored, charge)
		}
	}
}
