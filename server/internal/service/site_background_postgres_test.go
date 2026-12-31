package service

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func TestSiteBackgroundPostgres(t *testing.T) {
	dsn := os.Getenv("FCWX_SITE_TEST_DSN")
	if dsn == "" {
		t.Skip("set FCWX_SITE_TEST_DSN to run isolated temporary-table integration")
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal("test database unavailable")
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()
	err = db.Connection(func(conn *gorm.DB) error {
		if err := conn.Exec(`CREATE TEMP TABLE shared_configs (config_key text PRIMARY KEY, config_json jsonb NOT NULL, webdav_json jsonb NOT NULL, updated_at timestamptz NOT NULL)`).Error; err != nil {
			return err
		}
		if err := conn.Exec(`SET search_path TO pg_temp`).Error; err != nil {
			return err
		}
		var isolated bool
		if err := conn.Raw(`SELECT to_regclass('shared_configs') = to_regclass('pg_temp.shared_configs')`).Scan(&isolated).Error; err != nil {
			return err
		}
		if !isolated {
			t.Fatal("temporary table was not isolated")
		}
		s := NewSiteService(conn, nil)
		pngBytes := func(c color.RGBA) []byte {
			im := image.NewRGBA(image.Rect(0, 0, 16, 9))
			im.SetRGBA(0, 0, c)
			var b bytes.Buffer
			if err := png.Encode(&b, im); err != nil {
				t.Fatal(err)
			}
			return b.Bytes()
		}
		if _, err := s.Write(SiteSettings{LogoURL: "/test-logo.png"}); err != nil {
			return err
		}
		if _, err := s.WriteTheme("new-year"); err != nil {
			return err
		}
		first := pngBytes(color.RGBA{R: 200, A: 255})
		second := pngBytes(color.RGBA{G: 200, A: 255})
		a, err := s.WriteBackground("new-year", first)
		if err != nil {
			return err
		}
		oldURL := a.Backgrounds["new-year"]
		b, err := s.WriteBackground("christmas", second)
		if err != nil {
			return err
		}
		if len(b.Backgrounds) != 2 || b.LogoURL != "/test-logo.png" || b.ThemeID != "new-year" {
			t.Fatal("theme/logo/backgrounds did not merge")
		}
		c, err := s.WriteBackground("new-year", second)
		if err != nil {
			return err
		}
		newURL := c.Backgrounds["new-year"]
		if oldURL == newURL || len(c.Backgrounds) != 2 {
			t.Fatal("replace did not version or preserve other background")
		}
		if _, err := s.Background("new-year", oldURL[strings.LastIndex(oldURL, "/")+1:]); err == nil {
			t.Fatal("old background still public")
		}
		f, err := s.Background("new-year", newURL[strings.LastIndex(newURL, "/")+1:])
		if err != nil {
			return err
		}
		if !bytes.Equal(f.Content, second) {
			t.Fatal("stored image differs")
		}
		d, err := s.DeleteBackground("new-year")
		if err != nil {
			return err
		}
		if len(d.Backgrounds) != 1 || d.Backgrounds["christmas"] == "" || d.LogoURL != "/test-logo.png" || d.ThemeID != "new-year" {
			t.Fatal("delete affected other settings")
		}
		if _, err := s.Background("new-year", newURL[strings.LastIndex(newURL, "/")+1:]); err == nil {
			t.Fatal("deleted background still public")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
