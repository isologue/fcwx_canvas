package service

import (
	"bytes"
	"image"
	"image/png"
	"testing"
)

func TestSiteBackgroundValidation(t *testing.T) {
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewRGBA(image.Rect(0, 0, 16, 9))); err != nil {
		t.Fatal(err)
	}
	file, err := validateSiteBackground(b.Bytes())
	if err != nil || file.MIME != "image/png" || !siteBackgroundDigest.MatchString(file.Digest) {
		t.Fatalf("valid image rejected: %v", err)
	}
	for _, bad := range [][]byte{nil, []byte("<svg onload=alert(1)></svg>"), b.Bytes()[:30], make([]byte, MaxSiteBackgroundBytes+1)} {
		if _, err := validateSiteBackground(bad); err == nil {
			t.Fatal("invalid image accepted")
		}
	}
	if _, err := (&SiteService{}).WriteBackground("../bad", b.Bytes()); err == nil {
		t.Fatal("invalid theme accepted")
	}
	if _, err := (&SiteService{}).DeleteBackground("../bad"); err == nil {
		t.Fatal("invalid delete accepted")
	}
	if _, err := (&SiteService{}).Background("default", "bad"); err == nil {
		t.Fatal("invalid digest accepted")
	}
}
