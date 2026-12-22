package service

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

// 模型列表拉取统一先走 OpenAI 兼容的 GET /v1/models（Bearer 鉴权）：
// Midjourney 原生 / MJ Proxy / 聚合网关不需要各自实现；Gemini 直连原生接口时再回退 /v1beta/models。

func wireFetchModels(t *testing.T, apiFormat string, handler http.HandlerFunc) (*ChannelService, string) {
	t.Helper()
	db := newSettlementDB(t)
	if err := db.AutoMigrate(&model.Channel{}, &model.ChannelCredential{}); err != nil {
		t.Fatalf("建渠道表失败: %v", err)
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
	if err != nil {
		t.Fatalf("建 cipher 失败: %v", err)
	}
	cipherText, err := cipher.Encrypt("test-key")
	if err != nil {
		t.Fatalf("加密失败: %v", err)
	}
	if err := db.Create(&model.Channel{ID: "ch-fetch", Name: "Fetch", BaseURL: server.URL, Enabled: true}).Error; err != nil {
		t.Fatalf("建渠道失败: %v", err)
	}
	if err := db.Create(&model.ChannelCredential{ID: "cred-fetch", ChannelID: "ch-fetch", Name: "Key", APIKeyCipher: cipherText, APIFormat: apiFormat, Enabled: true}).Error; err != nil {
		t.Fatalf("建密钥失败: %v", err)
	}
	return NewChannelService(db, cipher), "cred-fetch"
}

func TestFetchModelsUsesOpenAIListForMidjourneyNative(t *testing.T) {
	var called atomic.Int64
	svc, credID := wireFetchModels(t, MidjourneyNativeAPIFormat, func(w http.ResponseWriter, r *http.Request) {
		called.Add(1)
		if r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer test-key" {
			http.Error(w, "bad auth", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"data": []any{
			map[string]any{"id": "midjourney"},
			map[string]any{"id": "mj_imagine"},
			map[string]any{"id": "gpt-image-2"},
		}})
	})
	models, err := svc.FetchModels(credID)
	if err != nil {
		t.Fatalf("原生协议拉取模型失败: %v", err)
	}
	if called.Load() != 1 {
		t.Fatalf("应只请求一次 OpenAI 模型列表，实际 %d 次", called.Load())
	}
	if strings.Join(models, ",") != "gpt-image-2,midjourney,mj_imagine" {
		t.Fatalf("模型列表 = %v", models)
	}
}

func TestFetchModelsPrefersOpenAIListForGeminiAndFallsBack(t *testing.T) {
	var openAiCalls, geminiCalls atomic.Int64
	svc, credID := wireFetchModels(t, "gemini", func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			openAiCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"data": []any{map[string]any{"id": "gemini-3-pro-image"}}})
		case "/v1beta/models":
			geminiCalls.Add(1)
			http.NotFound(w, r)
		default:
			http.NotFound(w, r)
		}
	})
	models, err := svc.FetchModels(credID)
	if err != nil {
		t.Fatalf("Gemini 应优先用 OpenAI 兼容列表: %v", err)
	}
	if openAiCalls.Load() != 1 || geminiCalls.Load() != 0 {
		t.Fatalf("请求次数 OpenAI=%d Gemini=%d，期望 1/0", openAiCalls.Load(), geminiCalls.Load())
	}
	if len(models) != 1 || models[0] != "gemini-3-pro-image" {
		t.Fatalf("模型列表 = %v", models)
	}

	// OpenAI 兼容接口不可用时，Gemini 回退到原生 /v1beta/models。
	var fallbackOpenAi, fallbackGemini atomic.Int64
	svc2, credID2 := wireFetchModels(t, "gemini", func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			fallbackOpenAi.Add(1)
			http.NotFound(w, r)
		case "/v1beta/models":
			fallbackGemini.Add(1)
			if r.URL.Query().Get("key") != "test-key" {
				http.Error(w, "bad key", http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"models": []any{map[string]any{"name": "models/gemini-3-pro-image"}}})
		default:
			http.NotFound(w, r)
		}
	})
	models, err = svc2.FetchModels(credID2)
	if err != nil {
		t.Fatalf("Gemini 原生兜底失败: %v", err)
	}
	if fallbackOpenAi.Load() != 1 || fallbackGemini.Load() != 1 {
		t.Fatalf("兜底请求次数 OpenAI=%d Gemini=%d，期望 1/1", fallbackOpenAi.Load(), fallbackGemini.Load())
	}
	if len(models) != 1 || models[0] != "gemini-3-pro-image" {
		t.Fatalf("Gemini 兜底模型列表 = %v", models)
	}
}

func TestFetchModelsNonGeminiDoesNotFallBackToGemini(t *testing.T) {
	var geminiCalls atomic.Int64
	svc, credID := wireFetchModels(t, "openai", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1beta/models" {
			geminiCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"models": []any{map[string]any{"name": "models/should-not-use"}}})
			return
		}
		http.NotFound(w, r)
	})
	if _, err := svc.FetchModels(credID); err == nil {
		t.Fatal("OpenAI 兼容列表失败时，非 Gemini 协议不应回退 Gemini 接口")
	}
	if geminiCalls.Load() != 0 {
		t.Fatalf("非 Gemini 协议不应请求 Gemini 原生接口，实际 %d 次", geminiCalls.Load())
	}
}
