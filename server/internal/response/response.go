package response

import "github.com/gin-gonic/gin"

// Body 是全站统一的响应结构，前端按 code === 0 判断成功。
type Body struct {
	Code int    `json:"code"`
	Data any    `json:"data"`
	Msg  string `json:"msg"`
}

// OK 返回成功响应。
func OK(c *gin.Context, data any) {
	c.JSON(200, Body{Code: 0, Data: data, Msg: ""})
}

// Fail 返回业务失败响应，HTTP 状态码保持 200，由 code 区分。
func Fail(c *gin.Context, code int, msg string) {
	c.JSON(200, Body{Code: code, Data: nil, Msg: msg})
}

// Abort 返回带 HTTP 状态码的失败响应，用于鉴权等需要真实状态码的场景。
func Abort(c *gin.Context, status int, code int, msg string) {
	c.AbortWithStatusJSON(status, Body{Code: code, Data: nil, Msg: msg})
}
