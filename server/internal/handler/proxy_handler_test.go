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
