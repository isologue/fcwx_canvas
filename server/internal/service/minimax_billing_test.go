package service

import (
	"bytes"
	"fmt"
	"mime/multipart"
	"testing"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

func TestMiniMaxVideoBilling(t *testing.T) {
	cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
	if err != nil {
		t.Fatal(err)
	}
	key, err := cipher.Encrypt("test")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		size string
		unit int64
	}{
		{"864x480", 1}, {"480x864", 1}, {"640x640", 1}, {"544x800", 1},
		{"800x544", 1}, {"576x736", 1}, {"736x576", 1}, {"992x416", 1},
		{"1376x768", 3}, {"768x1376", 3}, {"1024x1024", 3}, {"832x1248", 3},
		{"1248x832", 3}, {"896x1184", 3}, {"1184x896", 3}, {"1568x672", 3},
		{"768x1024", 3}, {"768x1366", 3},
		{"1920x1088", 4}, {"1088x1920", 4}, {"1440x1440", 4}, {"1184x1760", 4},
		{"1760x1184", 4}, {"1248x1664", 4}, {"1664x1248", 4}, {"2208x960", 4},
		{"2K", 8}, {"4K", 10},
	} {
		t.Run(tc.size, func(t *testing.T) {
			svc, db := newIdempotentCreateService(t)
			if err := db.Model(&model.User{}).Where("id = ?", "u-atomic").Update("credit_balance", 50000).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Updates(map[string]any{
				"api_format": "minimax", "api_format_mode": "manual", "api_key_cipher": key,
			}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{
				"credit_cost": 200, "billing_mode": "per_second",
				"price_tiers": `{"480p":100,"768p":300,"1080p":400,"2K":800,"4K":1000}`,
			}).Error; err != nil {
				t.Fatal(err)
			}
			for i, form := range []bool{false, true} {
				in := atomicCreateInput()
				in.Kind, in.TargetURL = model.JobKindVideo, "https://example.com/v1/videos"
				in.Body = []byte(fmt.Sprintf(`{"model":"test-model","seconds":"6","size":"%s"}`, tc.size))
				if form {
					var buf bytes.Buffer
					w := multipart.NewWriter(&buf)
					for key, value := range map[string]string{"model": in.Model, "size": tc.size, "seconds": "6"} {
						if err := w.WriteField(key, value); err != nil {
							t.Fatal(err)
						}
					}
					if err := w.Close(); err != nil {
						t.Fatal(err)
					}
					in.ContentType, in.Body = w.FormDataContentType(), buf.Bytes()
				}
				view, err := svc.Create(in)
				if err != nil {
					t.Fatal(err)
				}
				var job model.GenerationJob
				if err := db.First(&job, "id = ?", view.ID).Error; err != nil {
					t.Fatal(err)
				}
				if job.Status != model.JobStatusQueued || !bytes.Equal(job.BodyBytes, in.Body) {
					t.Fatalf("任务未保留已计价的原始尺寸/时长: status=%s body=%s", job.Status, job.BodyBytes)
				}
				var charge model.CreditTransaction
				if err := db.Where("request_id = ? AND type = ?", job.ChargeRequestID, "consume").First(&charge).Error; err != nil {
					t.Fatal(err)
				}
				if charge.Amount != -tc.unit*100*6 || charge.Refunded || charge.SettledSuccess {
					t.Fatalf("创建任务消费不一致: %+v", charge)
				}
				want := 50000 - int64(i+1)*tc.unit*100*6
				if got := readBalance(t, db, in.UserID); got != want || consumeRows(t, db, in.UserID) != int64(i+1) {
					t.Errorf("multipart=%v balance=%d want %d", form, got, want)
				}
			}
		})
	}
}

func TestMiniMaxTiersStayProtocolScoped(t *testing.T) {
	for _, tc := range []struct{ format, endpoint, want string }{
		{"openai", "videos", "2K"}, {"minimax", "videos", "1080p"},
		{"minimax", "images/generations", "1K|high"},
	} {
		p := mustParse(t, "https://example.test/v1/"+tc.endpoint, "application/json", tc.format, []byte(`{"size":"1440x1440","quality":"high"}`))
		_, tier := UserModelUnitPrice(model.UserModel{PriceTiers: map[string]int64{"2K|high": 10}}, p.Qualities, p.ImageContext)
		if tier != tc.want {
			t.Errorf("%+v: tier=%q", tc, tier)
		}
	}
}

func TestVideoProtocolSwitchBilling(t *testing.T) {
	cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
	if err != nil {
		t.Fatal(err)
	}
	key, err := cipher.Encrypt("test")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		format string
		form   bool
	}{{"openai", false}, {"openai", true}, {"sd", false}} {
		for _, tier := range []struct {
			resolution, size string
			cost             int64
		}{{"1080p", "1080x1920", 400}, {"720p", "720x1280", 300}} {
			t.Run(fmt.Sprintf("%s/%s/form=%v", tc.format, tier.resolution, tc.form), func(t *testing.T) {
				svc, db := newIdempotentCreateService(t)
				if err := db.Model(&model.User{}).Where("id = ?", "u-atomic").Update("credit_balance", 50000).Error; err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Updates(map[string]any{
					"api_format": tc.format, "api_format_mode": "manual", "api_key_cipher": key,
				}).Error; err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{
					"credit_cost": 200, "billing_mode": "per_second",
					"price_tiers": `{"720p":300,"1080p":400,"2K":800,"4K":1000}`,
				}).Error; err != nil {
					t.Fatal(err)
				}
				in := atomicCreateInput()
				in.Kind, in.TargetURL = model.JobKindVideo, "https://example.com/v1/videos"
				// 与前端直接切换视频协议后的 JSON / multipart 保持相同尺寸、档位、时长。
				in.Body = []byte(fmt.Sprintf(`{"model":"test-model","resolution":"%s","size":"%s","seconds":"6","duration":6,"aspect_ratio":"9:16"}`, tier.resolution, tier.size))
				if tc.format == "sd" {
					in.Body = []byte(fmt.Sprintf(`{"model":"test-model","input":{"prompt":"test"},"parameters":{"resolution":"%s","ratio":"9:16","duration":6}}`, tier.resolution))
				}
				if tc.form {
					var buf bytes.Buffer
					w := multipart.NewWriter(&buf)
					for k, v := range map[string]string{"model": in.Model, "resolution": tier.resolution, "size": tier.size, "seconds": "6", "duration": "6", "aspect_ratio": "9:16"} {
						if err := w.WriteField(k, v); err != nil {
							t.Fatal(err)
						}
					}
					if err := w.Close(); err != nil {
						t.Fatal(err)
					}
					in.ContentType, in.Body = w.FormDataContentType(), buf.Bytes()
				}
				if _, err := svc.Create(in); err != nil {
					t.Fatal(err)
				}
				want := int64(50000) - tier.cost*6
				if got := readBalance(t, db, in.UserID); got != want || consumeRows(t, db, in.UserID) != 1 {
					t.Fatalf("balance=%d want %d, consumes=%d", got, want, consumeRows(t, db, in.UserID))
				}
			})
		}
	}
}
