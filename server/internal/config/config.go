package config

import (
	"os"
	"strconv"
	"strings"
)

// Config 汇总服务运行所需的全部环境变量。
type Config struct {
	Port          string
	DatabaseURL   string
	JWTSecret     string
	JWTExpireHour int
	AdminUsername string
	AdminPassword string
	// EncryptionKey 用于加密渠道 API Key，必须是 32 字节的十六进制或原文。
	EncryptionKey string
	// CORSOrigins 允许的前端来源，逗号分隔。
	CORSOrigins []string
	// MOAIBaseURL 是用户绑定 MOAI 账号、查询余额、创建 API Key 的中转站地址。
	MOAIBaseURL string
	// MOAIConsoleURL 是钱包「更早的记录去 MOAI 后台」跳转的地址。
	MOAIConsoleURL string
	// MOAIHostPatterns 是走 BYOK 的渠道域名匹配（逗号分隔，支持 *. 前缀）。
	MOAIHostPatterns string
}

func Load() Config {
	config := Config{
		Port:             env("PORT", "8380"),
		DatabaseURL:      env("DATABASE_URL", defaultDatabaseURL()),
		JWTSecret:        env("JWT_SECRET", "infinite-canvas-dev-secret"),
		JWTExpireHour:    envInt("JWT_EXPIRE_HOURS", 168),
		AdminUsername:    env("ADMIN_USERNAME", "admin"),
		AdminPassword:    env("ADMIN_PASSWORD", "admin"),
		EncryptionKey:    env("ENCRYPTION_KEY", ""),
		CORSOrigins:      strings.Split(env("CORS_ORIGINS", "http://127.0.0.1:3003,http://localhost:3003"), ","),
		MOAIBaseURL:      strings.TrimRight(env("MOAI_BASE_URL", "https://direct-iav.moai.wiki"), "/"),
		MOAIConsoleURL:   strings.TrimRight(env("MOAI_CONSOLE_URL", ""), "/"),
		MOAIHostPatterns: env("MOAI_HOST_PATTERNS", "*.moai.wiki"),
	}
	if config.MOAIConsoleURL == "" {
		config.MOAIConsoleURL = config.MOAIBaseURL + "/console/log"
	}
	return config
}

func defaultDatabaseURL() string {
	return "postgres://infinite_canvas:infinite_canvas@postgres:5432/infinite_canvas?sslmode=disable"
}

func env(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func envInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value <= 0 {
		return fallback
	}
	return value
}
