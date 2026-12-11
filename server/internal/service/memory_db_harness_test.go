package service

import (
	"fmt"
	"sync/atomic"
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// 内存 SQLite 夹具：给结算/调度这类依赖真实 SQL 的用例提供服务实例。
//
// sqlite 的 "file::memory:" 在同一进程内共享同一个库，多个用例相邻运行时
// 会互相看到对方的表和数据（曾导致「单独跑通过、全量跑失败」）。
// 因此每个用例都用唯一 DSN 建独立库。

var memoryDBSeq atomic.Int64

// openMemoryDB 开一个独立的内存库。
func openMemoryDB(t *testing.T) *gorm.DB {
	t.Helper()
	dsn := fmt.Sprintf("file:memdb-%d?mode=memory&cache=shared", memoryDBSeq.Add(1))
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("打开内存库失败: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	return db
}
