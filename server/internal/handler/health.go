package handler

import (
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"github.com/infinite-canvas/server/internal/response"
)

// Health 返回服务与数据库状态，供容器探针和手工验证使用。
func Health(db *gorm.DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		sqlDB, err := db.DB()
		if err != nil {
			response.Fail(c, 500, "数据库不可用")
			return
		}
		if err := sqlDB.Ping(); err != nil {
			response.Fail(c, 500, "数据库连接失败")
			return
		}
		response.OK(c, gin.H{"status": "ok"})
	}
}