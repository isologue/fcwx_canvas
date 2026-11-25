package database

import (
	"fmt"
	"log"
	"strings"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"github.com/infinite-canvas/server/internal/model"
)

// Open 建立 Postgres 连接，并在首次启动时建表。
func Open(dsn string) (*gorm.DB, error) {
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Warn),
		// 沿用前端已有的 text 主键与下划线命名，不做复数化。
		NamingStrategy: schemaNaming{},
	})
	if err != nil {
		return nil, fmt.Errorf("连接数据库失败: %w", err)
	}

	sqlDB, err := db.DB()
	if err != nil {
		return nil, err
	}
	sqlDB.SetMaxOpenConns(20)
	sqlDB.SetMaxIdleConns(10)
	sqlDB.SetConnMaxLifetime(time.Hour)

	if err := sqlDB.Ping(); err != nil {
		return nil, fmt.Errorf("数据库不可用: %w", err)
	}

	if err := Migrate(db); err != nil {
		return nil, err
	}
	return db, nil
}

// Migrate 只新建 Go 后端自己的表。旧表由前端建于同一库中，
// 结构已稳定且含真实数据，交给 AutoMigrate 会误改约束导致启动失败。
func Migrate(db *gorm.DB) error {
	if err := db.AutoMigrate(model.NewModels()...); err != nil {
		return fmt.Errorf("建表失败: %w", err)
	}
	if err := ensureTransactionTypeConstraint(db); err != nil {
		return err
	}
	log.Printf("数据库结构就绪")
	return nil
}

// ensureTransactionTypeConstraint 让流水表的 type 约束包含兑换码类型。
//
// 该约束由旧库的建表语句创建，AutoMigrate 不会改动它；新增流水类型时必须
// 单独重建，否则写入会被数据库拒绝。先删后建，重复执行是幂等的。
func ensureTransactionTypeConstraint(db *gorm.DB) error {
	allowed := []string{
		model.CreditTypeConsume,
		model.CreditTypeRefund,
		model.CreditTypeAdminAdjust,
		model.CreditTypeRedeem,
	}
	quoted := make([]string, 0, len(allowed))
	for _, value := range allowed {
		quoted = append(quoted, "'"+value+"'")
	}
	sql := fmt.Sprintf(`
		ALTER TABLE credit_transactions DROP CONSTRAINT IF EXISTS credit_transactions_type_check;
		ALTER TABLE credit_transactions ADD CONSTRAINT credit_transactions_type_check
			CHECK (type IN (%s))`, strings.Join(quoted, ", "))
	if err := db.Exec(sql).Error; err != nil {
		return fmt.Errorf("更新点数流水类型约束失败: %w", err)
	}
	return nil
}