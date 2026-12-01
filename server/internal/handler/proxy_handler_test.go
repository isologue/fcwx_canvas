package handler

import "testing"

func TestExtractSeconds(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want int64
	}{
		{"empty", "", 1},
		{"number seconds", `{"seconds":6,"duration":6}`, 6},
		{"string seconds", `{"seconds":"6","duration":6}`, 6},
		{"string duration", `{"duration":"10"}`, 10},
		{"float duration", `{"duration":6.4}`, 6},
		{"invalid", `not-json`, 1},
		{"zero falls back", `{"seconds":0,"duration":0}`, 1},
	}
	for _, tc := range cases {
		if got := extractSeconds([]byte(tc.raw)); got != tc.want {
			t.Errorf("%s: extractSeconds(%q) = %d, want %d", tc.name, tc.raw, got, tc.want)
		}
	}
}

func TestParseSecondsValue(t *testing.T) {
	cases := map[string]int64{
		"6": 6, `"6"`: 6, "6.4": 6, "0": 0, "-1": 0, "": 0, "null": 0, "abc": 0,
	}
	for input, want := range cases {
		if got := parseSecondsValue(input); got != want {
			t.Errorf("parseSecondsValue(%q) = %d, want %d", input, got, want)
		}
	}
}

func TestExtractModelFromURL(t *testing.T) {
	cases := map[string]string{
		"https://example.com/v1beta/models/gemini-2.5-flash:generateContent":     "gemini-2.5-flash",
		"https://example.com/v1/models/models/gemini-2.5-pro:predictLongRunning": "gemini-2.5-pro",
		"https://example.com/v1beta/models/gemini-2.0-flash":                     "gemini-2.0-flash",
		"https://example.com/v1/images/generations":                              "",
		"https://example.com/v1beta/models/gemini%2D2.5-flash:generateContent":   "gemini-2.5-flash",
	}
	for input, want := range cases {
		if got := extractModelFromURL(input); got != want {
			t.Errorf("extractModelFromURL(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestExtractSecondsField(t *testing.T) {
	cases := []struct {
		raw     string
		want    int64
		has     bool
		wantErr bool
	}{
		{`{"seconds":"6","duration":6}`, 6, true, false},
		{`{"seconds":6}`, 6, true, false},
		{`{"duration":"10"}`, 10, true, false},
		{`{"parameters":{"durationSeconds":8}}`, 8, true, false},
		{`{"parameters":{"durationSeconds":"8"}}`, 8, true, false},
		{`{"seconds":6,"parameters":{"durationSeconds":8}}`, 0, false, true},
		{`{"model":"x"}`, 0, false, false},
		{`{"seconds":"6","duration":8}`, 0, false, true},
		{`{"seconds":"abc"}`, 0, false, true},
		{`{"seconds":4000}`, 0, false, true},
	}
	for _, tc := range cases {
		got, has, err := extractSecondsField([]byte(tc.raw))
		if (err != nil) != tc.wantErr {
			t.Errorf("extractSecondsField(%q) err=%v, wantErr=%v", tc.raw, err, tc.wantErr)
		}
		if got != tc.want || has != tc.has {
			t.Errorf("extractSecondsField(%q) = (%d,%v), want (%d,%v)", tc.raw, got, has, tc.want, tc.has)
		}
	}
}
