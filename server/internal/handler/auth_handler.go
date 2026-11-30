package handler

import (
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/auth"
	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/model"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

type AuthHandler struct {
	service  *service.AuthService
	sessions *auth.Manager
}

func NewAuthHandler(service *service.AuthService, sessions *auth.Manager) *AuthHandler {
	return &AuthHandler{service: service, sessions: sessions}
}

type loginInput struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func (h *AuthHandler) Login(c *gin.Context) {
	var input loginInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}

	user, session, err := h.service.Login(input.Username, input.Password)
	if err != nil {
		if errors.Is(err, service.ErrInvalidCredentials) {
			response.Abort(c, 401, 401, err.Error())
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}

	h.writeSession(c, session)
	response.OK(c, gin.H{"user": presentUser(*user)})
}

type registerInput struct {
	Username    string `json:"username"`
	Password    string `json:"password"`
	DisplayName string `json:"displayName"`
}

func (h *AuthHandler) Register(c *gin.Context) {
	var input registerInput
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Fail(c, 400, "请求参数格式错误")
		return
	}

	user, session, err := h.service.Register(input.Username, input.Password, input.DisplayName)
	if err != nil {
		if errors.Is(err, service.ErrUserExists) {
			response.Abort(c, 409, 409, err.Error())
			return
		}
		response.Fail(c, 400, err.Error())
		return
	}

	h.writeSession(c, session)
	response.OK(c, gin.H{"user": presentUser(*user)})
}

func (h *AuthHandler) Logout(c *gin.Context) {
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(auth.CookieName, "", -1, "/", "", false, true)
	response.OK(c, gin.H{"ok": true})
}

// Session 返回当前登录用户；未登录时返回 null，前端据此显示登录页。
func (h *AuthHandler) Session(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.OK(c, gin.H{"user": nil})
		return
	}
	user, err := h.service.LoadUser(session.ID)
	if err != nil {
		// 用户被删除后静默清掉 cookie，避免前端反复拿到失效会话。
		c.SetCookie(auth.CookieName, "", -1, "/", "", false, true)
		response.OK(c, gin.H{"user": nil})
		return
	}
	response.OK(c, gin.H{"user": presentUser(*user)})
}

func (h *AuthHandler) writeSession(c *gin.Context, session auth.Session) {
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(auth.CookieName, h.sessions.EncodeSession(session), h.sessions.ExpireSeconds(), "/", "", false, true)
}

// userDTO 是下发前端的用户字段，不包含密码哈希。
type userDTO struct {
	ID            string  `json:"id"`
	Username      string  `json:"username"`
	DisplayName   string  `json:"displayName"`
	AvatarURL     string  `json:"avatarUrl"`
	Role          string  `json:"role"`
	CreditBalance float64 `json:"creditBalance"`
	CreatedAt     string  `json:"createdAt"`
}

func presentUser(user model.User) userDTO {
	return userDTO{
		ID:            user.ID,
		Username:      user.Username,
		DisplayName:   user.DisplayName,
		AvatarURL:     user.AvatarURL,
		Role:          user.Role,
		CreditBalance: service.CentsToCredits(user.CreditBalance),
		CreatedAt:     user.CreatedAt.Format(time.RFC3339),
	}
}
