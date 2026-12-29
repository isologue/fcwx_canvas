package service

import (
	"testing"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

func TestNormalizeImageResponseFormat(t *testing.T) {
	cases := map[string]string{
		"":         "",
		"   ":      "",
		"url":      "url",
		" URL ":    "url",
		"b64_json": "b64_json",
		"base64":   "",
		"whatever": "",
	}
	for input, want := range cases {
		if got := normalizeImageResponseFormat(input); got != want {
			t.Fatalf("normalizeImageResponseFormat(%q) = %q，期望 %q", input, got, want)
		}
	}
}

func TestSaveCredentialPersistsUnspecifiedImageResponseFormat(t *testing.T) {
	db := newSettlementDB(t)
	if err := db.AutoMigrate(&model.Channel{}, &model.ChannelCredential{}, &model.ChannelModel{}); err != nil {
		t.Fatalf("建渠道表失败: %v", err)
	}
	cipher, err := crypto.NewCipher("test-secret-for-image-response-format")
	if err != nil {
		t.Fatalf("建 cipher 失败: %v", err)
	}
	if err := db.Create(&model.Channel{ID: "ch-format", Name: "Format", BaseURL: "https://example.com", Enabled: true}).Error; err != nil {
		t.Fatalf("建渠道失败: %v", err)
	}
	svc := NewChannelService(db, cipher)

	save := func(id, format string) CredentialView {
		t.Helper()
		view, err := svc.SaveCredential(CredentialInput{
			ID: id, ChannelID: "ch-format", Name: "Key " + id, APIKey: "test-key",
			APIFormat: "openai", APIFormatMode: "auto", ImageResponseFormat: format,
		})
		if err != nil {
			t.Fatalf("保存密钥 %s 失败: %v", id, err)
		}
		var row model.ChannelCredential
		if err := db.Where("id = ?", id).First(&row).Error; err != nil {
			t.Fatalf("查询密钥 %s 失败: %v", id, err)
		}
		if row.ImageResponseFormat != view.ImageResponseFormat {
			t.Fatalf("密钥 %s 返回值 %q 与落库 %q 不一致", id, view.ImageResponseFormat, row.ImageResponseFormat)
		}
		return view
	}

	// 新密钥默认「不指定」：存空串，不能偷偷回填成 url。
	if view := save("cred-empty", ""); view.ImageResponseFormat != "" {
		t.Fatalf("不指定应保持空串，实际 %q", view.ImageResponseFormat)
	}
	if view := save("cred-url", "url"); view.ImageResponseFormat != "url" {
		t.Fatalf("URL 应保持 url，实际 %q", view.ImageResponseFormat)
	}
	if view := save("cred-b64", "b64_json"); view.ImageResponseFormat != "b64_json" {
		t.Fatalf("Base64 应保持 b64_json，实际 %q", view.ImageResponseFormat)
	}
	if view := save("cred-unknown", "weird-format"); view.ImageResponseFormat != "" {
		t.Fatalf("未知格式应按不指定处理，实际 %q", view.ImageResponseFormat)
	}

	// 编辑已有密钥（API Key 留空）时也要能清回「不指定」，且密钥密文不变。
	var before model.ChannelCredential
	if err := db.Where("id = ?", "cred-url").First(&before).Error; err != nil {
		t.Fatalf("查询编辑前密钥失败: %v", err)
	}
	view, err := svc.SaveCredential(CredentialInput{ID: "cred-url", ChannelID: "ch-format", Name: "Key cred-url", APIFormat: "openai", ImageResponseFormat: ""})
	if err != nil {
		t.Fatalf("编辑清空格式失败: %v", err)
	}
	var after model.ChannelCredential
	if err := db.Where("id = ?", "cred-url").First(&after).Error; err != nil {
		t.Fatalf("查询编辑后密钥失败: %v", err)
	}
	if view.ImageResponseFormat != "" || after.ImageResponseFormat != "" {
		t.Fatalf("编辑后应清为不指定，实际 view=%q row=%q", view.ImageResponseFormat, after.ImageResponseFormat)
	}
	if after.APIKeyCipher != before.APIKeyCipher || after.APIKeyCipher == "" {
		t.Fatalf("留空 API Key 应沿用原密文")
	}
}
