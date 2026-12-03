package service

import (
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
)

func TestNormalizePriceQuality(t *testing.T) {
	cases := map[string]string{
		"720":       "720p",
		"720P":      "720p",
		"1280x720":  "720p",
		"1920x1080": "1080p",
		"2k":        "2K",
		"3840x2160": "4K",
		"high":      "",
		"1024x1024": "",
	}
	for input, want := range cases {
		if got := NormalizePriceQuality(input); got != want {
			t.Fatalf("NormalizePriceQuality(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestImagePresetScales(t *testing.T) {
	for size, want := range imagePresetScales {
		if got := NormalizeImageResolution(size); got != want {
			t.Fatalf("NormalizeImageResolution(%q) = %q, want %q", size, got, want)
		}
	}
}

func TestNormalizeImagePriceKeys(t *testing.T) {
	if got := NormalizeImageResolution("1536x1024"); got != "1K" {
		t.Fatalf("NormalizeImageResolution = %q, want 1K", got)
	}
	if got := NormalizeImageResolution("4096x4096"); got != "4K" {
		t.Fatalf("NormalizeImageResolution = %q, want 4K", got)
	}
	if got := NormalizePriceTierKey("2K|high"); got != "2K|high" {
		t.Fatalf("NormalizePriceTierKey = %q, want 2K|high", got)
	}
	if got := NormalizePriceTierKey("2K|极高"); got != "" {
		t.Fatalf("invalid quality key = %q, want empty", got)
	}
	if got := NormalizeImageQuality("highest"); got != "max" {
		t.Fatalf("highest quality = %q, want max", got)
	}
}
func TestUserModelImageUnitPrice(t *testing.T) {
	item := model.UserModel{
		CreditCost: 100,
		PriceTiers: map[string]int64{
			"1K|low":  100,
			"2K|high": 400,
			"4K|max":  1600,
			"720p":    200,
		},
	}
	if got, key := UserModelUnitPrice(item, []string{"2K", "high", "2K|high"}, true); got != 400 || key != "2K|high" {
		t.Fatalf("image tier = (%d, %q), want (400, 2K|high)", got, key)
	}
	if got, key := UserModelUnitPrice(item, []string{"720p"}, false); got != 200 || key != "720p" {
		t.Fatalf("video tier = (%d, %q), want (200, 720p)", got, key)
	}
}

func TestUserModelUnitPrice(t *testing.T) {
	item := model.UserModel{
		CreditCost:     100,
		PriceTiers:     map[string]int64{"720p": 200, "1080p": 400, "4K": 1600},
		DefaultQuality: "1080p",
	}
	if got, quality := UserModelUnitPrice(item, []string{"720p"}, false); got != 200 || quality != "720p" {
		t.Fatalf("matched tier = (%d, %q), want (200, 720p)", got, quality)
	}
	if got, _ := UserModelUnitPrice(item, []string{"720p", "4K"}, false); got != 1600 {
		t.Fatalf("multi-quality should take highest price, got %d", got)
	}
	if got, quality := UserModelUnitPrice(item, []string{"high"}, false); got != 400 || quality != "1080p" {
		t.Fatalf("default tier = (%d, %q), want (400, 1080p)", got, quality)
	}
	item.DefaultQuality = ""
	if got, consistency := UserModelUnitPrice(item, nil, false); got != 100 || consistency != "" {
		t.Fatalf("fallback = (%d, %q), want (100, empty)", got, consistency)
	}
}
