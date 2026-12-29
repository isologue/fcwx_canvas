package service

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
)

// 走真实 Create、扣款 SQL 与幂等重放，不能让默认视频价格泄漏到图片/语音。
func TestCapabilityPricing80(t *testing.T) {
	for _, prices := range [][2]int64{{100, 500}, {500, 100}} {
		for _, billing := range []string{"per_call", "per_second"} {
			for _, tc := range []struct {
				name, kind, path, fields string
				unit                     int64
				seconds                  int64
			}{
				{"image-auto", "image", "/v1/images/generations", `"quality":"high"`, prices[0], 1},
				{"image-1k", "image", "/v1/images/generations", `"quality":"high","size":"1024x1024"`, 200, 1},
				{"image-2k", "image", "/v1/images/generations", `"quality":"high","size":"2048x2048"`, 400, 1},
				{"audio", "audio", "/v1/audio/speech", `"input":"hello","voice":"alloy"`, prices[0], 1},
				{"audio-extra-video-tier", "audio", "/v1/audio/speech", `"input":"hello","size":"720p"`, prices[0], 1},
				{"file", "file", "/v1/files/generations", `"prompt":"hello"`, prices[0], 1},
				{"video-default", "video", "/v1/videos", `"seconds":6`, prices[1], 6},
				{"video-explicit", "video", "/v1/videos", `"seconds":6,"size":"1080p"`, 700, 6},
				{"gemini-video-default", "video", "/v1beta/models/test-model:predictLongRunning", `"instances":[{"prompt":"hello"}],"parameters":{"durationSeconds":6}`, prices[1], 6},
				{"gemini-video-explicit", "video", "/v1beta/models/test-model:predictLongRunning", `"instances":[{"prompt":"hello"}],"parameters":{"durationSeconds":6,"resolution":"1080p"}`, 700, 6},
				{"video-disguised-as-audio", "audio", "/v1/videos", `"seconds":6`, prices[1], 6},
			} {
				t.Run(fmt.Sprintf("%d-%d/%s/%s", prices[0], prices[1], billing, tc.name), func(t *testing.T) {
					svc, db := newIdempotentCreateService(t)
					if strings.Contains(tc.path, ":predictLongRunning") {
						if err := db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Updates(map[string]any{"api_format": "gemini", "api_format_mode": "manual"}).Error; err != nil {
							t.Fatal(err)
						}
					}
					tiers, _ := json.Marshal(map[string]int64{"720p": prices[1], "1080p": 700, "1K|high": 200, "2K|high": 400})
					if err := db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{"credit_cost": prices[0], "billing_mode": billing, "default_quality": "720p", "price_tiers": string(tiers)}).Error; err != nil {
						t.Fatal(err)
					}
					if err := db.Model(&model.User{}).Where("id = ?", "u-atomic").Update("credit_balance", 6000).Error; err != nil {
						t.Fatal(err)
					}
					in := idempotentInput(testSubmitID(0))
					in.Kind, in.TargetURL = tc.kind, "https://example.com"+tc.path
					in.Body = []byte(`{"model":"test-model",` + tc.fields + `}`)
					job, err := svc.Create(in)
					if err != nil {
						t.Fatal(err)
					}
					replay, err := svc.Create(in)
					if err != nil || replay.ID != job.ID {
						t.Fatalf("replay=%+v err=%v", replay, err)
					}
					want := tc.unit
					if billing == "per_second" {
						want *= tc.seconds
					}
					if got := readBalance(t, db, "u-atomic"); got != 6000-want {
						t.Fatalf("balance=%d want=%d", got, 6000-want)
					}
					if countJobs(t, db, "u-atomic") != 1 || consumeRows(t, db, "u-atomic") != 1 {
						t.Fatal("duplicate job or charge")
					}
					var charge model.CreditTransaction
					if err := db.Where("user_id = ? AND type = ?", "u-atomic", "consume").First(&charge).Error; err != nil {
						t.Fatal(err)
					}
					if charge.Amount != -want || charge.Refunded || charge.SettledSuccess {
						t.Fatalf("charge=%+v want=%d", charge, want)
					}
				})
			}
		}
	}
}

func TestVideoPricingContext80(t *testing.T) {
	for _, tc := range []struct {
		target string
		video  bool
	}{
		{"https://example.com/v1/videos", true},
		{"https://example.com/proxy/v1/videos/?seconds=6", true},
		{"https://example.com/v1/audio/speech?path=/videos", false},
		{"https://videos.example.com/v1/responses", false},
		{"https://example.com/v1/videos-other", false},
		{"https://example.com/v1beta/models/veo:predictLongRunning", true},
		{"https://example.com/v1beta/models/gemini:generateContent", false},
		{"https://example.com/v1/audio/speech?method=:predictLongRunning", false},
	} {
		t.Run(tc.target, func(t *testing.T) {
			params, err := ParseBillingParams(tc.target, "application/json", "openai", []byte(`{"size":"720p"}`))
			if err != nil || params.VideoContext != tc.video {
				t.Fatalf("params=%+v err=%v", params, err)
			}
		})
	}
}
