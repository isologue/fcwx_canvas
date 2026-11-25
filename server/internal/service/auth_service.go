package service

import (
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/infinite-canvas/server/internal/auth"
	"github.com/infinite-canvas/server/internal/model"
)

var (
	ErrInvalidCredentials = errors.New("用户名或密码不正确")
	ErrUserExists         = errors.New("该用户名已被注册")
	ErrUserNotFound       = errors.New("用户不存在")
)

type AuthService struct {
	db       *gorm.DB
	sessions *auth.Manager
}

func NewAuthService(db *gorm.DB, sessions *auth.Manager) *AuthService {
	return &AuthService{db: db, sessions: sessions}
}

// Login 校验账号密码并返回会话。
func (s *AuthService) Login(username, password string) (*model.User, auth.Session, error) {
	username = strings.TrimSpace(username)
	if username == "" || password == "" {
		return nil, auth.Session{}, ErrInvalidCredentials
	}

	var user model.User
	if err := s.db.Where("username = ?", username).First(&user).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, auth.Session{}, ErrInvalidCredentials
		}
		return nil, auth.Session{}, err
	}
	if !s.sessions.VerifyPassword(password, user.PasswordHash) {
		return nil, auth.Session{}, ErrInvalidCredentials
	}
	return &user, s.sessionFor(user), nil
}

// Register 创建普通用户账号，用户名重复时返回 ErrUserExists。
func (s *AuthService) Register(username, password, displayName string) (*model.User, auth.Session, error) {
	username = strings.TrimSpace(username)
	if len(username) < 3 || len(password) < 6 {
		return nil, auth.Session{}, errors.New("用户名至少 3 位，密码至少 6 位")
	}

	var count int64
	if err := s.db.Model(&model.User{}).Where("username = ?", username).Count(&count).Error; err != nil {
		return nil, auth.Session{}, err
	}
	if count > 0 {
		return nil, auth.Session{}, ErrUserExists
	}

	if strings.TrimSpace(displayName) == "" {
		displayName = username
	}
	user := model.User{
		ID:           newID(),
		Username:     username,
		DisplayName:  displayName,
		AvatarURL:    "",
		PasswordHash: s.sessions.HashPassword(password),
		Role:         "user",
	}
	if err := s.db.Create(&user).Error; err != nil {
		return nil, auth.Session{}, err
	}
	return &user, s.sessionFor(user), nil
}

// LoadUser 按 id 读取最新用户，用于 /auth/session 刷新用户信息。
func (s *AuthService) LoadUser(id string) (*model.User, error) {
	var user model.User
	if err := s.db.Where("id = ?", id).First(&user).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}
	return &user, nil
}

// AdminList 返回全部用户，按创建时间正序，便于管理后台查看。
func (s *AuthService) AdminList() ([]model.User, error) {
	var users []model.User
	err := s.db.Order("created_at ASC").Find(&users).Error
	return users, err
}

// AdminCreateInput 是管理端新建用户的入参。
type AdminCreateInput struct {
	Username    string
	Password    string
	DisplayName string
	Role        string
}

// AdminCreate 由管理员创建用户，可以指定角色。
func (s *AuthService) AdminCreate(input AdminCreateInput) (*model.User, error) {
	username := strings.TrimSpace(input.Username)
	if username == "" || input.Password == "" {
		return nil, errors.New("请输入用户名和密码")
	}
	var count int64
	if err := s.db.Model(&model.User{}).Where("username = ?", username).Count(&count).Error; err != nil {
		return nil, err
	}
	if count > 0 {
		return nil, ErrUserExists
	}
	displayName := strings.TrimSpace(input.DisplayName)
	if displayName == "" {
		displayName = username
	}
	role := "user"
	if input.Role == "admin" {
		role = "admin"
	}
	user := model.User{
		ID:           newID(),
		Username:     username,
		DisplayName:  displayName,
		AvatarURL:    "",
		PasswordHash: s.sessions.HashPassword(input.Password),
		Role:         role,
	}
	if err := s.db.Create(&user).Error; err != nil {
		return nil, err
	}
	return &user, nil
}

// AdminUpdateInput 是管理端修改用户的入参，密码为空表示不修改。
type AdminUpdateInput struct {
	ID          string
	Username    string
	Password    string
	DisplayName string
	Role        string
}

// AdminUpdate 修改用户信息；用户名重复时明确报错，避免撞唯一索引。
func (s *AuthService) AdminUpdate(input AdminUpdateInput) (*model.User, error) {
	var current model.User
	if err := s.db.Where("id = ?", input.ID).First(&current).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}

	username := strings.TrimSpace(input.Username)
	if username == "" {
		username = current.Username
	}
	if username != current.Username {
		var count int64
		if err := s.db.Model(&model.User{}).Where("username = ? AND id <> ?", username, input.ID).Count(&count).Error; err != nil {
			return nil, err
		}
		if count > 0 {
			return nil, ErrUserExists
		}
	}

	displayName := strings.TrimSpace(input.DisplayName)
	if displayName == "" {
		displayName = current.DisplayName
	}
	role := current.Role
	if input.Role == "admin" || input.Role == "user" {
		role = input.Role
	}
	passwordHash := current.PasswordHash
	if input.Password != "" {
		passwordHash = s.sessions.HashPassword(input.Password)
	}

	if err := s.db.Model(&model.User{}).Where("id = ?", input.ID).Updates(map[string]any{
		"username":      username,
		"display_name":  displayName,
		"password_hash": passwordHash,
		"role":          role,
		"updated_at":    time.Now(),
	}).Error; err != nil {
		return nil, err
	}
	current.Username = username
	current.DisplayName = displayName
	current.PasswordHash = passwordHash
	current.Role = role
	return &current, nil
}

// AdminDelete 删除用户。管理员不能删除自己，该校验由 handler 负责。
func (s *AuthService) AdminDelete(id string) error {
	return s.db.Where("id = ?", id).Delete(&model.User{}).Error
}

func (s *AuthService) sessionFor(user model.User) auth.Session {
	return auth.Session{
		ID:          user.ID,
		Username:    user.Username,
		DisplayName: user.DisplayName,
		AvatarURL:   user.AvatarURL,
		Role:        user.Role,
		Exp:         time.Now().Add(time.Duration(168) * time.Hour).UnixMilli(),
	}
}

// SessionFromUser 供需要重新签发 cookie 的场景使用。
func (s *AuthService) SessionFromUser(user model.User) auth.Session {
	return s.sessionFor(user)
}