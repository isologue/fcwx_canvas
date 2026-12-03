package handler

import (
	"fmt"
	"reflect"
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
	"github.com/isologue/fcwx/server/internal/service"
)

func extractedCandidates(raw []byte, apiFormat string, imageContext bool) []string {
	candidates, _ := extractBillingQualities(raw, apiFormat, imageContext)
	return candidates
}

func TestExtractBillingQualities(t *testing.T) {
	raw := []byte(`{"resolution":"720p","size":"1280x720","parameters":{"resolution":"1080p"}}`)
	if got, want := extractedCandidates(raw, "openai", false), []string{"720p", "1280x720", "1080p"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("extractBillingQualities = %#v, want %#v", got, want)
	}
	imageRaw := []byte(`{"resolution":"2K","quality":"high"}`)
	if got, want := extractedCandidates(imageRaw, "openai", true), []string{"2K", "high", "2K|high"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("image qualities = %#v, want %#v", got, want)
	}
	geminiRaw := []byte(`{"generationConfig":{"imageConfig":{"imageSize":"4K"}},"resolution":"1K","quality":"low"}`)
	gotGemini, imageContext := extractBillingQualities(geminiRaw, "gemini", false)
	if !imageContext {
		t.Fatal("Gemini image request should be image context")
	}
	for _, want := range []string{"4K", "4K|low", "4K|medium", "4K|high", "4K|xhigh", "4K|max"} {
		found := false
		for _, item := range gotGemini {
			if item == want {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("Gemini candidates %#v missing %q", gotGemini, want)
		}
	}
	for _, item := range gotGemini {
		if item == "1K" || item == "1K|low" {
			t.Fatalf("Gemini candidates should ignore low hint fields, got %#v", gotGemini)
		}
	}
	geminiItem := model.UserModel{CreditCost: 100, PriceTiers: map[string]int64{"1K|low": 100, "4K|high": 1600}}
	if cost, key := service.UserModelUnitPrice(geminiItem, gotGemini, true); key != "4K|high" || cost != 1600 {
		t.Fatalf("Gemini price = (%d, %q), low hint fields must not lower 4K", cost, key)
	}
	empty, context := extractBillingQualities(nil, "openai", true)
	if empty != nil || !context {
		t.Fatalf("empty body should return nil/context, got %#v/%v", empty, context)
	}
}

func TestImagePresetBillingCandidates(t *testing.T) {
	item := model.UserModel{
		CreditCost: 100,
		PriceTiers: map[string]int64{
			"1K|high": 100,
			"2K|high": 400,
			"4K|high": 1600,
		},
	}
	cases := map[string]string{
		"1024x1536": "1K",
		"1536x1024": "1K",
		"2048x1152": "2K",
		"1360x2048": "2K",
		"2880x2880": "4K",
		"3840x2160": "4K",
	}
	for size, scale := range cases {
		raw := []byte(fmt.Sprintf(`{"size":%q,"quality":"high"}`, size))
		cost, key := service.UserModelUnitPrice(item, extractedCandidates(raw, "openai", true), true)
		if key != scale+"|high" || cost != item.PriceTiers[scale+"|high"] {
			t.Fatalf("size %s resolved to (%d, %q), want %s|high", size, cost, key, scale)
		}
	}
}

func TestImageOmittedQualityStillUsesTiers(t *testing.T) {
	item := model.UserModel{CreditCost: 100, PriceTiers: map[string]int64{"4K|high": 1600, "4K|max": 2400}}
	raw := []byte(`{"model":"demo","size":"3840x2160"}`)
	cost, key := service.UserModelUnitPrice(item, extractedCandidates(raw, "openai", true), true)
	if cost != 2400 || key != "4K|max" {
		t.Fatalf("omitted quality = (%d, %q), want highest 4K tier", cost, key)
	}
	multipartCost, multipartKey := service.UserModelUnitPrice(item, billingCandidates([]string{"3840x2160"}, nil, true), true)
	if multipartCost != 2400 || multipartKey != "4K|max" {
		t.Fatalf("multipart omitted quality = (%d, %q), want highest 4K tier", multipartCost, multipartKey)
	}
}

func TestGeminiFieldIgnoredForOpenAI(t *testing.T) {
	item := model.UserModel{CreditCost: 100, PriceTiers: map[string]int64{"1K|high": 100, "4K|high": 1600}}
	raw := []byte(`{"model":"gpt-image-1","size":"3840x2160","quality":"high","generationConfig":{"imageConfig":{"imageSize":"1K"}}}`)
	cost, key := service.UserModelUnitPrice(item, extractedCandidates(raw, "openai", true), true)
	if cost != 1600 || key != "4K|high" {
		t.Fatalf("OpenAI request with Gemini field = (%d, %q), want real 4K tier", cost, key)
	}
}

func TestMissingTierInheritsBasePrice(t *testing.T) {
	item := model.UserModel{CreditCost: 1600, PriceTiers: map[string]int64{"1K|high": 100}}
	raw := []byte(`{"size":"3840x2160","quality":"high","resolution":"1K"}`)
	cost, key := service.UserModelUnitPrice(item, extractedCandidates(raw, "openai", true), true)
	if cost != 1600 {
		t.Fatalf("missing 4K tier should inherit base 1600, got (%d, %q)", cost, key)
	}

	autoItem := model.UserModel{CreditCost: 1600, PriceTiers: map[string]int64{"4K|low": 100}}
	autoRaw := []byte(`{"size":"3840x2160","quality":"auto"}`)
	if cost, _ := service.UserModelUnitPrice(autoItem, extractedCandidates(autoRaw, "openai", true), true); cost != 1600 {
		t.Fatalf("auto quality should include base price for missing tiers, got %d", cost)
	}
}

func TestImageAndVideoTiersDoNotMix(t *testing.T) {
	item := model.UserModel{
		CreditCost: 100,
		PriceTiers: map[string]int64{"4K|high": 100, "4K": 2000},
	}
	imageRaw := []byte(`{"size":"3840x2160","quality":"high"}`)
	imageCandidates := extractedCandidates(imageRaw, "openai", true)
	if cost, key := service.UserModelUnitPrice(item, imageCandidates, true); cost != 100 || key != "4K|high" {
		t.Fatalf("image request hit video tier: (%d, %q)", cost, key)
	}
	videoCandidates := []string{"4K"}
	if cost, key := service.UserModelUnitPrice(item, videoCandidates, false); cost != 2000 || key != "4K" {
		t.Fatalf("video request hit image tier: (%d, %q)", cost, key)
	}
}

func TestIsImageBillingEndpoint(t *testing.T) {
	for target, want := range map[string]bool{
		"https://api.example.com/v1/images/generations":           true,
		"https://api.example.com/v1/images/edits":                 true,
		"https://api.example.com/v1/videos":                       false,
		"https://api.example.com/v1beta/models/x:generateContent": false,
	} {
		if got := isImageBillingEndpoint(target); got != want {
			t.Fatalf("isImageBillingEndpoint(%q) = %v, want %v", target, got, want)
		}
	}
}
