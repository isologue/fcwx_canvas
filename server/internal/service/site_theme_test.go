package service

import "testing"

func TestSiteThemePresets(t *testing.T) {
	for _, id := range []string{"default", "new-year", "new-years-eve", "christmas", "dragon-boat"} {
		if !validSiteTheme(id) || normalizeSiteTheme(id) != id {
			t.Fatalf("valid theme rejected: %q", id)
		}
	}
	for _, id := range []string{"", "unknown", "../default", "<script>", "__proto__"} {
		if validSiteTheme(id) || normalizeSiteTheme(id) != defaultSiteTheme {
			t.Fatalf("invalid theme accepted: %q", id)
		}
		if _, err := (&SiteService{}).WriteTheme(id); err == nil {
			t.Fatalf("invalid theme reached persistence: %q", id)
		}
	}
}
