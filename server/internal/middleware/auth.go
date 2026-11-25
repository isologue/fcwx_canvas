package middleware

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/auth"
	"github.com/infinite-canvas/server/internal/response"
)

const sessionKey = "session"

// RequireSession 校验登录 cookie，失败返回 401。
func RequireSession(manager *auth.Manager) gin.HandlerFunc {
	return func(c *gin.Context) {
		value, err := c.Cookie(auth.CookieName)
		if err != nil {
			response.Abort(c, http.StatusUnauthorized, 401, "请先登录")
			return
		}
		session, err := manager.DecodeSession(value)
		if err != nil {
			response.Abort(c, http.StatusUnauthorized, 401, "登录已过期")
			return
		}
		c.Set(sessionKey, session)
		c.Next()
	}
}

// RequireAdmin 在 RequireSession 之后使用，要求管理员角色。
func RequireAdmin() gin.HandlerFunc {
	return func(c *gin.Context) {
		session, ok := CurrentSession(c)
		if !ok || session.Role != "admin" {
			response.Abort(c, http.StatusForbidden, 403, "需要管理员权限")
			return
		}
		c.Next()
	}
}

// CurrentSession 取出当前请求的会话。
func CurrentSession(c *gin.Context) (*auth.Session, bool) {
	value, exists := c.Get(sessionKey)
	if !exists {
		return nil, false
	}
	session, ok := value.(*auth.Session)
	return session, ok
}