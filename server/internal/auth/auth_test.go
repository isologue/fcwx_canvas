package auth

import (
	"testing"
	"time"
)

// 这两个用例锁定与前端 TypeScript 实现的一致性，改动算法会立刻失败。
// 期望值取自旧库 app_users 表里的真实 password_hash。
func TestHashPasswordMatchesFrontend(t *testing.T) {
	// 与旧库运行时的 JWT_SECRET 一致。
	manager := NewManager("ChangeMe_JWT_Secret_2026", 1)

	cases := []struct {
		password string
		want     string
	}{
		// admin / admin2026
		{"admin2026", "e3cfad6c88a555b4266e774021117501dd7e6c3237c87b5482ccf40770414359"},
		// perfcheck / test123456
		{"test123456", "fe1f7a8bafd0ef697b98bc7f9778a83d56b30deddce8c3b6ee1a9030b0bf9c8d"},
	}

	for _, tc := range cases {
		if got := manager.HashPassword(tc.password); got != tc.want {
			t.Errorf("HashPassword(%q) = %s, 期望 %s", tc.password, got, tc.want)
		}
	}
}

func TestVerifyLegacyHash(t *testing.T) {
	manager := NewManager("ChangeMe_JWT_Secret_2026", 1)
	const legacyAdminHash = "e3cfad6c88a555b4266e774021117501dd7e6c3237c87b5482ccf40770414359"

	if !manager.VerifyPassword("admin2026", legacyAdminHash) {
		t.Fatal("旧库管理员密码应能通过 Go 校验")
	}
	if manager.VerifyPassword("wrong-password", legacyAdminHash) {
		t.Fatal("错误密码必须拒绝")
	}
}

func TestSessionRoundTrip(t *testing.T) {
	manager := NewManager("test-secret", 1)
	session := Session{ID: "u1", Username: "bob", DisplayName: "Bob", Role: "admin", Exp: time.Now().Add(time.Hour).UnixMilli()}
	encoded := manager.EncodeSession(session)
	decoded, err := manager.DecodeSession(encoded)
	if err != nil {
		t.Fatalf("解码失败: %v", err)
	}
	if decoded.ID != session.ID || decoded.Role != session.Role {
		t.Fatalf("会话内容不一致: %+v", decoded)
	}
}

func TestSessionRejectsTamperedSignature(t *testing.T) {
	manager := NewManager("test-secret", 1)
	encoded := manager.EncodeSession(Session{ID: "u1", Exp: time.Now().Add(time.Hour).UnixMilli()})
	if _, err := manager.DecodeSession(encoded + "x"); err == nil {
		t.Fatal("被篡改的签名必须拒绝")
	}
}

func TestSessionRejectsExpired(t *testing.T) {
	manager := NewManager("test-secret", 1)
	encoded := manager.EncodeSession(Session{ID: "u1", Exp: time.Now().Add(-time.Hour).UnixMilli()})
	if _, err := manager.DecodeSession(encoded); err == nil {
		t.Fatal("过期会话必须拒绝")
	}
}

func TestVerifyPassword(t *testing.T) {
	manager := NewManager("test-secret", 1)
	hash := manager.HashPassword("hunter2")
	if !manager.VerifyPassword("hunter2", hash) {
		t.Fatal("正确密码应通过")
	}
	if manager.VerifyPassword("wrong", hash) {
		t.Fatal("错误密码应拒绝")
	}
}
