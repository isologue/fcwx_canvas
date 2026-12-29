package service

import (
	"bytes"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"testing"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

// 尺寸与前端 79-P1-1 的真实 JSON/multipart 请求逐项对应；这里走实际建任务、SQL 扣款及幂等重放。
func assertImagePricing79(t *testing.T, size string, unit int64, billing string, count int, form bool) {
	t.Helper()
	svc, db := newIdempotentCreateService(t)
	cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
	if err != nil {
		t.Fatal(err)
	}
	key, err := cipher.Encrypt("test")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Updates(map[string]any{
		"api_format": "openai", "api_format_mode": "manual", "api_key_cipher": key,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{
		"credit_cost": 100, "billing_mode": billing, "price_tiers": `{"1K|high":200,"2K|high":400,"4K|high":800}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.User{}).Where("id = ?", "u-atomic").Update("credit_balance", 2000).Error; err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{}
	for i := 0; i < count; i++ {
		in := idempotentInput(fmt.Sprintf("%s-%d", testSubmitID(0), i))
		in.TargetURL = "https://example.com/v1/images/generations"
		payload := map[string]any{"model": in.Model, "prompt": "test", "quality": "high", "n": 1}
		if size != "" {
			payload["size"] = size
		}
		in.Body, err = json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if form {
			in.TargetURL = "https://example.com/v1/images/edits"
			var body bytes.Buffer
			writer := multipart.NewWriter(&body)
			for key, value := range payload {
				if err := writer.WriteField(key, fmt.Sprint(value)); err != nil {
					t.Fatal(err)
				}
			}
			part, err := writer.CreateFormFile("image", "ref.png")
			if err != nil {
				t.Fatal(err)
			}
			if _, err = part.Write([]byte("test-only-reference")); err != nil {
				t.Fatal(err)
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			in.ContentType, in.Body = writer.FormDataContentType(), body.Bytes()
		}
		job, err := svc.Create(in)
		if err != nil {
			t.Fatal(err)
		}
		if ids[job.ID] {
			t.Fatal("不同提交号创建了相同任务")
		}
		ids[job.ID] = true
		replay, err := svc.Create(in)
		if err != nil || replay.ID != job.ID {
			t.Fatalf("幂等重放不一致: %+v %v", replay, err)
		}
		var stored model.GenerationJob
		if err := db.First(&stored, "id = ?", job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if stored.Status != model.JobStatusQueued || !bytes.Equal(stored.BodyBytes, in.Body) {
			t.Fatalf("建任务修改了原请求: %+v", stored)
		}
		var charge model.CreditTransaction
		if err := db.Where("request_id = ? AND type = ?", stored.ChargeRequestID, "consume").First(&charge).Error; err != nil {
			t.Fatal(err)
		}
		if charge.Amount != -unit || charge.Refunded || charge.SettledSuccess {
			t.Fatalf("错误消费: %+v", charge)
		}
	}
	if got := countJobs(t, db, "u-atomic"); got != int64(count) {
		t.Fatalf("jobs=%d want=%d", got, count)
	}
	if got := consumeRows(t, db, "u-atomic"); got != int64(count) {
		t.Fatalf("consumes=%d want=%d", got, count)
	}
	if got := readBalance(t, db, "u-atomic"); got != 2000-int64(count)*unit {
		t.Fatalf("balance=%d want=%d", got, 2000-int64(count)*unit)
	}
}

func TestImagePricePreview79(t *testing.T) {
	for _, tc := range []struct {
		size string
		unit int64
	}{
		{"1824x1024", 400}, {"1024x1024", 200}, {"2048x2048", 400}, {"", 100},
		{"1536x864", 200}, {"2048x1152", 400}, {"1024x1024", 200}, {"2880x2880", 800},
	} {
		for _, form := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/form=%v", tc.size, form), func(t *testing.T) { assertImagePricing79(t, tc.size, tc.unit, "per_call", 1, form) })
		}
	}
}

func TestImageBatchPricePreview79(t *testing.T) {
	for _, billing := range []string{"per_call", "per_second"} {
		for _, count := range []int{1, 4} {
			for _, form := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s/%d/form=%v", billing, count, form), func(t *testing.T) { assertImagePricing79(t, "1024x1024", 200, billing, count, form) })
			}
		}
	}
}
