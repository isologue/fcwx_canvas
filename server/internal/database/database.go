package database

import (
	_ "embed"
	"fmt"
	"log"
	"strings"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"github.com/isologue/fcwx/server/internal/model"
)

//go:embed schema.sql
var schemaSQL string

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
	// 全新数据库先导入 fcwx 的完整基础结构，再让 AutoMigrate 做增量校正。
	var hasBaseTables bool
	if err := db.Raw(`SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'app_users')`).Scan(&hasBaseTables).Error; err != nil {
		return err
	}
	if !hasBaseTables {
		if err := db.Exec(schemaSQL).Error; err != nil {
			return fmt.Errorf("初始化基础表失败: %w", err)
		}
	}
	if err := db.AutoMigrate(model.NewModels()...); err != nil {
		return fmt.Errorf("建表失败: %w", err)
	}
	if err := ensureCreditCents(db); err != nil {
		return err
	}
	if err := ensureChannelCredentials(db); err != nil {
		return err
	}
	if err := ensureUserFileJobID(db); err != nil {
		return err
	}
	if err := ensureAiCallLogAPIPath(db); err != nil {
		return err
	}
	if err := ensureTransactionTypeConstraint(db); err != nil {
		return err
	}
	if err := ensureTimestampDefaults(db); err != nil {
		return err
	}
	log.Printf("数据库结构就绪")
	return nil
}

// ensureCreditCents 把点数的旧整数语义迁移成「内部整数 = 0.01 点」。
// 现有余额、流水、模型单价、兑换码面额统一乘以 100；用 shared_configs 标记避免重复放大。
func ensureCreditCents(db *gorm.DB) error {
	var hasOldTables bool
	if err := db.Raw(`SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'app_users')
		AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'credit_transactions')`).Scan(&hasOldTables).Error; err != nil {
		return err
	}
	if !hasOldTables {
		return nil
	}
	var done bool
	if err := db.Raw(`SELECT EXISTS (SELECT 1 FROM shared_configs WHERE config_key = 'migration_credit_cents')`).Scan(&done).Error; err != nil {
		return err
	}
	if done {
		return nil
	}
	return db.Transaction(func(tx *gorm.DB) error {
		statements := []string{
			`UPDATE app_users SET credit_balance = credit_balance * 100`,
			`UPDATE credit_transactions SET amount = amount * 100, balance_after = balance_after * 100`,
			`UPDATE channel_models SET credit_cost = credit_cost * 100`,
			`UPDATE user_models SET credit_cost = credit_cost * 100`,
			`UPDATE redeem_codes SET credits = credits * 100`,
			`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at)
			 VALUES ('migration_credit_cents', '{"done":true}'::jsonb, '{}'::jsonb, NOW())
			 ON CONFLICT (config_key) DO NOTHING`,
		}
		for _, statement := range statements {
			if err := tx.Exec(statement).Error; err != nil {
				return fmt.Errorf("迁移点数小数精度失败: %w", err)
			}
		}
		return nil
	})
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

// ensureTimestampDefaults 给点数流水补默认时间并修掉历史空值。
//
// created_at 是允许为空的列，之前有脚本手工插入流水时没写时间，
// 列表按 created_at DESC 排序时 NULL 会跑到最前面（NULLS FIRST），
// 看起来像一条没有时间、一直置顶的记录。这里补默认值并回填空值。
func ensureTimestampDefaults(db *gorm.DB) error {
	if err := db.Exec(`ALTER TABLE credit_transactions ALTER COLUMN created_at SET DEFAULT NOW()`).Error; err != nil {
		return err
	}
	return db.Exec(`UPDATE credit_transactions SET created_at = NOW() WHERE created_at IS NULL`).Error
}

// ensureChannelCredentials 把「渠道自带一把密钥」的旧结构迁移成
// 「渠道（共享 Base URL）→ 密钥（每把密钥一个协议）→ 模型」。
//
// 项目未上线，这里直接按新结构重建，不做旧字段兼容：每个旧渠道生成一把
// 「默认密钥」继承原来的密钥与协议配置，模型平移到这把密钥下，随后删掉旧列。
// 通过 information_schema 判断是否已经迁移，重复启动安全。
// ensureUserFileJobID 给已存在的 user_files 补 job_id。
//
// job_id 记录这条文件由哪个生成任务写入，与文件内容在同一个事务里落库。
// 有了它，进程在「产物已保存、产物键尚未落库」之间崩溃时，重启能按任务反查产物：
// 要么补成功结算，要么退款并把残留清掉，不会出现「退了款还能拿到结果」。
func ensureUserFileJobID(db *gorm.DB) error {
	var exists bool
	if err := db.Raw(`SELECT EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_name = 'user_files' AND column_name = 'job_id'
	)`).Scan(&exists).Error; err != nil {
		return fmt.Errorf("检查文件表结构失败: %w", err)
	}
	if exists {
		return nil
	}
	if err := db.Exec(`ALTER TABLE user_files ADD COLUMN job_id text NOT NULL DEFAULT ''`).Error; err != nil {
		return fmt.Errorf("补充文件表任务字段失败: %w", err)
	}
	if err := db.Exec(`CREATE INDEX IF NOT EXISTS idx_user_files_job_id ON user_files (user_id, job_id)`).Error; err != nil {
		return fmt.Errorf("建立文件表任务索引失败: %w", err)
	}
	return nil
}

// ensureAiCallLogAPIPath 给已存在的 ai_call_logs 补 api_path 列。
// 调用日志的旧表不在 AutoMigrate 里，新列必须显式补；已有记录留空，
// 查询时对任务日志会回退用 generation_jobs.target_url 推出路径。
func ensureAiCallLogAPIPath(db *gorm.DB) error {
	var tableExists bool
	if err := db.Raw(`SELECT EXISTS (
		SELECT 1 FROM information_schema.tables WHERE table_name = 'ai_call_logs'
	)`).Scan(&tableExists).Error; err != nil {
		return fmt.Errorf("检查调用日志表失败: %w", err)
	}
	if !tableExists {
		return nil
	}
	var columnExists bool
	if err := db.Raw(`SELECT EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_name = 'ai_call_logs' AND column_name = 'api_path'
	)`).Scan(&columnExists).Error; err != nil {
		return fmt.Errorf("检查调用日志表结构失败: %w", err)
	}
	if columnExists {
		return nil
	}
	if err := db.Exec(`ALTER TABLE ai_call_logs ADD COLUMN api_path text NOT NULL DEFAULT ''`).Error; err != nil {
		return fmt.Errorf("补充调用日志接口路径字段失败: %w", err)
	}
	return nil
}

func ensureChannelCredentials(db *gorm.DB) error {
	var hasLegacy bool
	if err := db.Raw(`SELECT EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_name = 'channels' AND column_name = 'api_format'
	)`).Scan(&hasLegacy).Error; err != nil {
		return fmt.Errorf("检查渠道结构失败: %w", err)
	}
	if hasLegacy {
		if err := db.Exec(`
			INSERT INTO channel_credentials
				(id, channel_id, name, api_key_cipher, api_format, api_format_mode,
				 image_response_format, reference_image_request_format, enabled, sort_order, created_at, updated_at)
			SELECT 'cred-' || c.id, c.id, '默认密钥', c.api_key_cipher, c.api_format, c.api_format_mode,
			       c.image_response_format, c.reference_image_request_format, TRUE, 0, NOW(), NOW()
			FROM channels c
			WHERE NOT EXISTS (SELECT 1 FROM channel_credentials cc WHERE cc.channel_id = c.id)
		`).Error; err != nil {
			return fmt.Errorf("迁移渠道密钥失败: %w", err)
		}
		if err := db.Exec(`
			UPDATE channel_models cm
			SET credential_id = cc.id
			FROM channel_credentials cc
			WHERE cc.channel_id = cm.channel_id AND cm.credential_id IS NULL
		`).Error; err != nil {
			return fmt.Errorf("迁移渠道模型归属失败: %w", err)
		}
		for _, statement := range []string{
			`ALTER TABLE channel_models DROP COLUMN IF EXISTS channel_id`,
			`ALTER TABLE channels DROP COLUMN IF EXISTS api_key_cipher`,
			`ALTER TABLE channels DROP COLUMN IF EXISTS api_format`,
			`ALTER TABLE channels DROP COLUMN IF EXISTS api_format_mode`,
			`ALTER TABLE channels DROP COLUMN IF EXISTS image_response_format`,
			`ALTER TABLE channels DROP COLUMN IF EXISTS reference_image_request_format`,
		} {
			if err := db.Exec(statement).Error; err != nil {
				return fmt.Errorf("清理旧渠道字段失败: %w", err)
			}
		}
		log.Printf("已把渠道密钥迁移到 channel_credentials")
	}
	// 迁移完成后模型必须归属某把密钥，这里补上非空约束。
	if err := db.Exec(`ALTER TABLE channel_models ALTER COLUMN credential_id SET NOT NULL`).Error; err != nil {
		return fmt.Errorf("设置模型归属约束失败: %w", err)
	}
	return nil
}
