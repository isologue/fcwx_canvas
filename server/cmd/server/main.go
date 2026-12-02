package main

import (
	"fmt"
	"log"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/infinite-canvas/server/internal/auth"
	"github.com/infinite-canvas/server/internal/config"
	"github.com/infinite-canvas/server/internal/crypto"
	"github.com/infinite-canvas/server/internal/database"
	"github.com/infinite-canvas/server/internal/router"
	"github.com/infinite-canvas/server/internal/service"
	"gorm.io/gorm"
)

func main() {
	cfg := config.Load()

	db, err := database.Open(cfg.DatabaseURL)
	if err != nil {
		log.Fatalf("启动失败: %v", err)
	}

	cipher, err := crypto.NewCipher(cfg.EncryptionKey)
	if err != nil {
		log.Fatalf("加密密钥无效: %v", err)
	}

	sessions := auth.NewManager(cfg.JWTSecret, cfg.JWTExpireHour)
	if err := ensureAdmin(db, sessions, cfg.AdminUsername, cfg.AdminPassword); err != nil {
		log.Printf("初始化管理员失败: %v", err)
	}

	// 素材自动清理改由 Go 托管，与手动清理共用同一份策略和锁。
	service.StartResourceCleanupScheduler(db)

	engine := gin.New()
	engine.Use(gin.Logger(), gin.Recovery())
	router.Register(engine, router.Deps{DB: db, Cipher: cipher, Sessions: sessions, Config: cfg})

	log.Printf("服务启动，监听 :%s", cfg.Port)
	if err := engine.Run(":" + cfg.Port); err != nil {
		log.Fatalf("HTTP 服务退出: %v", err)
	}
}
func ensureAdmin(db *gorm.DB, sessions *auth.Manager, username, password string) error {
	if username == "" || password == "" {
		return nil
	}
	var count int64
	if err := db.Table("app_users").Where("role = ?", "admin").Count(&count).Error; err != nil {
		return err
	}
	if count > 0 {
		return nil
	}
	hash := sessions.HashPassword(password)
	id := fmt.Sprintf("admin-%d", time.Now().UnixNano())
	return db.Exec(`
		INSERT INTO app_users (id, username, display_name, avatar_url, password_hash, role)
		VALUES (?, ?, ?, '', ?, 'admin')
		ON CONFLICT (username) DO UPDATE SET
			display_name = EXCLUDED.display_name,
			password_hash = EXCLUDED.password_hash,
			role = 'admin',
			updated_at = NOW()`,
		id, username, username, hash,
	).Error
}
