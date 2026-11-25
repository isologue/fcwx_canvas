package handler

import (
	"errors"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/middleware"
	"github.com/infinite-canvas/server/internal/response"
	"github.com/infinite-canvas/server/internal/service"
)

// 管理端用户接口单独放一个文件，避免和登录注册混在一起。

// AdminUsers 返回全部用户。
func (h *AuthHandler) AdminUsers(c *gin.Context) {
	users, err := h.service.AdminList()
	if err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	out := make([]userDTO, 0, len(users))
	for _, item := range users {
		out = append(out, presentUser(item))
	}
	response.OK(c, gin.H{"users": out})
}

// AdminCreateUser 新建用户。
func (h *AuthHandler) AdminCreateUser(c *gin.Context) {
	var input struct {
		Username    string `json:"username"`
		Password    string `json:"password"`
		DisplayName string `json:"displayName"`
		Role        string `json:"role"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	user, err := h.service.AdminCreate(service.AdminCreateInput{
		Username:    input.Username,
		Password:    input.Password,
		DisplayName: input.DisplayName,
		Role:        input.Role,
	})
	if err != nil {
		if errors.Is(err, service.ErrUserExists) {
			response.Abort(c, 409, 409, "用户名已存在")
			return
		}
		response.Abort(c, 400, 400, err.Error())
		return
	}
	response.OK(c, gin.H{"user": presentUser(*user)})
}

// AdminUpdateUser 修改用户信息，密码留空表示不改。
func (h *AuthHandler) AdminUpdateUser(c *gin.Context) {
	var input struct {
		ID          string `json:"id"`
		Username    string `json:"username"`
		Password    string `json:"password"`
		DisplayName string `json:"displayName"`
		Role        string `json:"role"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		response.Abort(c, 400, 400, "请求格式错误")
		return
	}
	if input.ID == "" {
		response.Abort(c, 400, 400, "缺少用户ID")
		return
	}
	user, err := h.service.AdminUpdate(service.AdminUpdateInput{
		ID:          input.ID,
		Username:    input.Username,
		Password:    input.Password,
		DisplayName: input.DisplayName,
		Role:        input.Role,
	})
	if err != nil {
		if errors.Is(err, service.ErrUserNotFound) {
			response.Abort(c, 404, 404, "用户不存在")
			return
		}
		if errors.Is(err, service.ErrUserExists) {
			response.Abort(c, 409, 409, "用户名已存在")
			return
		}
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"user": presentUser(*user)})
}

// AdminDeleteUser 删除用户，禁止删除自己以免把管理后台锁死。
func (h *AuthHandler) AdminDeleteUser(c *gin.Context) {
	session, ok := middleware.CurrentSession(c)
	if !ok {
		response.Abort(c, 401, 401, "请先登录")
		return
	}
	var input struct {
		ID string `json:"id"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || input.ID == "" {
		response.Abort(c, 400, 400, "缺少用户ID")
		return
	}
	if input.ID == session.ID {
		response.Abort(c, 400, 400, "不能删除当前登录的超级管理员")
		return
	}
	if err := h.service.AdminDelete(input.ID); err != nil {
		response.Fail(c, 500, err.Error())
		return
	}
	response.OK(c, gin.H{"ok": true})
}