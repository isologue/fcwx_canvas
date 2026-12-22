package service

import "testing"

func TestAPIPathFromURL(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{"https://direct-iav.moai.wiki/mj/submit/imagine", "/mj/submit/imagine"},
		{"https://direct-iav.moai.wiki/mj/submit/action", "/mj/submit/action"},
		{"https://direct-iav.moai.wiki/v1/images/generations", "/v1/images/generations"},
		{"https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image:generateContent?key=x", "/v1beta/models/gemini-3-pro-image:generateContent"},
		{"https://api.example.com/v1/videos?seconds=10", "/v1/videos"},
		{"", ""},
		{"://bad", ""},
	}
	for _, tc := range cases {
		if got := apiPathFromURL(tc.raw); got != tc.want {
			t.Fatalf("apiPathFromURL(%q) = %q，期望 %q", tc.raw, got, tc.want)
		}
	}
}
