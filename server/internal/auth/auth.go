package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// CookieName 与前端保持一致，切换后端时已登录会话仍然有效。
const CookieName = "infinite_canvas_session"

// Session 是写进 cookie 的会话载荷。
type Session struct {
	ID          string `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	AvatarURL   string `json:"avatarUrl"`
	Role        string `json:"role"`
	Exp         int64  `json:"exp"`
}

// Manager 负责密码哈希与 cookie 签名，算法与前端 TypeScript 实现逐位一致。
type Manager struct {
	secret     string
	expireHour int
}

func NewManager(secret string, expireHour int) *Manager {
	if expireHour <= 0 {
		expireHour = 168
	}
	return &Manager{secret: secret, expireHour: expireHour}
}

// HashPassword 复刻前端 hashPassword：
// createHmac("sha256", JWT_SECRET).update(password).digest("hex")
func (m *Manager) HashPassword(password string) string {
	mac := hmac.New(sha256.New, []byte(m.secret))
	mac.Write([]byte(password))
	return hex.EncodeToString(mac.Sum(nil))
}

// VerifyPassword 用常数时间比较，避免时序侧信道。
func (m *Manager) VerifyPassword(password, expectedHash string) bool {
	actual := m.HashPassword(password)
	return subtle.ConstantTimeCompare([]byte(actual), []byte(expectedHash)) == 1
}

func (m *Manager) sign(payload string) string {
	mac := hmac.New(sha256.New, []byte(m.secret))
	mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

// EncodeSession 生成 base64url(payload).signature，与前端格式相同。
func (m *Manager) EncodeSession(session Session) string {
	if session.Exp == 0 {
		session.Exp = time.Now().Add(time.Duration(m.expireHour) * time.Hour).UnixMilli()
	}
	payload, _ := json.Marshal(session)
	base := base64.RawURLEncoding.EncodeToString(payload)
	return base + "." + m.sign(base)
}

// DecodeSession 校验签名并解析会话，签名不符或过期返回错误。
func (m *Manager) DecodeSession(value string) (*Session, error) {
	if value == "" {
		return nil, errors.New("缺少会话")
	}
	parts := strings.SplitN(value, ".", 2)
	if len(parts) != 2 {
		return nil, errors.New("会话格式错误")
	}
	base, signature := parts[0], parts[1]
	if subtle.ConstantTimeCompare([]byte(m.sign(base)), []byte(signature)) != 1 {
		return nil, errors.New("会话签名无效")
	}
	raw, err := base64.RawURLEncoding.DecodeString(base)
	if err != nil {
		return nil, err
	}
	var session Session
	if err := json.Unmarshal(raw, &session); err != nil {
		return nil, err
	}
	if session.Exp > 0 && time.Now().UnixMilli() > session.Exp {
		return nil, errors.New("会话已过期")
	}
	return &session, nil
}

// ExpireSeconds 返回 cookie 的 Max-Age。
func (m *Manager) ExpireSeconds() int {
	return m.expireHour * 3600
}