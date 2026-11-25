package middleware

import (
	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/auth"
)

// OptionalSession 尝试解析登录态但不强制要求，用于 /auth/session 这类可以匿名访问的接口。
func OptionalSession(manager *auth.Manager) gin.HandlerFunc {
	return func(c *gin.Context) {
		if value, err := c.Cookie(auth.CookieName); err == nil {
			if session, err := manager.DecodeSession(value); err == nil {
				c.Set(sessionKey, session)
			}
		}
		c.Next()
	}
}