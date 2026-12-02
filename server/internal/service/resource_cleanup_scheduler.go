package service

import (
	"log"
	"time"

	"gorm.io/gorm"
)

// 定时清理的默认周期。清理任务本身还会受「24 小时内只跑一次」的策略约束，
// 因此这个周期只是检查频率，不会真的每小时删一次数据。
const defaultCleanupInterval = time.Hour

// StartResourceCleanupScheduler 启动后台素材清理。
//
// 与手动清理共用同一份保留策略和同一把 advisory lock，
// 多个实例同时跑也不会互相踩。force=false 表示尊重「一天一次」的限制。
func StartResourceCleanupScheduler(db *gorm.DB) {
	service := NewResourceAdminService(db)

	run := func() {
		result, err := service.Cleanup(false)
		if err != nil {
			log.Printf("素材定时清理失败: %v", err)
			return
		}
		if result.Skipped {
			return
		}
		log.Printf("素材定时清理完成: %v", result.Result)
	}

	go func() {
		// 启动后先跑一次，补上服务停机期间错过的那次。
		run()
		ticker := time.NewTicker(defaultCleanupInterval)
		defer ticker.Stop()
		for range ticker.C {
			run()
		}
	}()
}
