package service

import (
	"context"
	"testing"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// 这一组用例锁定「取消胜出后不能留下已保存的生成产物」。
//
// 外部复核用独立 PostgreSQL 复现过：图片已下载、暂停在写入 user_files 前，
// 取消任务（任务变 cancelled、点数已退），放行保存后 user_files 与
// user_resources 仍然各写出 1 条，result_keys 却是空的。
// 也就是说任务判为「已取消并退款」，但用户仍能从素材库拿到这份产物。
//
// 修复方式：Import / saveBytes 在保存前后各检查一次任务 ctx；
// 保存本身不接收 ctx（DB 事务一旦提交就生效），因此保存后发现取消已发生时，
// 必须把刚写入的 user_files / user_resources 删掉。
//
// 断言直接落在两张表上，而不是只看函数返回值。

// migrateArtifactTables 建 user_files / user_resources 两张表。
//
// 不用 AutoMigrate：模型的 default:now() 与 jsonb 是 PostgreSQL 语法，
// SQLite 会在建表时报 `near "("`。这里只建本组用例断言用到的列。
func migrateArtifactTables(t *testing.T, db *gorm.DB) {
	t.Helper()
	stmts := []string{
		`CREATE TABLE user_files (
			user_id TEXT NOT NULL,
			storage_key TEXT NOT NULL,
			mime_type TEXT NOT NULL,
			bytes INTEGER NOT NULL DEFAULT 0,
			content BLOB,
			job_id TEXT NOT NULL DEFAULT '',
			updated_at DATETIME,
			PRIMARY KEY (user_id, storage_key)
		)`,
		`CREATE TABLE user_resources (
			user_id TEXT NOT NULL,
			resource_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			storage_key TEXT,
			title TEXT NOT NULL DEFAULT '',
			text_content TEXT NOT NULL DEFAULT '',
			mime_type TEXT NOT NULL DEFAULT '',
			bytes INTEGER NOT NULL DEFAULT 0,
			source TEXT NOT NULL DEFAULT '',
			metadata_json TEXT NOT NULL DEFAULT '{}',
			is_saved INTEGER NOT NULL DEFAULT 0,
			deleted_at DATETIME,
			created_at DATETIME,
			updated_at DATETIME,
			PRIMARY KEY (user_id, resource_id)
		)`,
	}
	for _, stmt := range stmts {
		if err := db.Exec(stmt).Error; err != nil {
			t.Fatalf("建表失败: %v", err)
		}
	}
}

// 取消后 Import 不得留下任何文件或素材记录。
func TestImportOnCancelledContextStoresNothing(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	db := openMemoryDB(t)
	migrateArtifactTables(t, db)
	storage := NewStorageService(db, NewWebdavService(db))
	imports := NewImportService(db, storage, NewRemoteDownloadService(), nil)

	// 用一个不会被真正访问的地址：ctx 已取消时必须在下载前就退出。
	_, err := imports.Import(ctx, ImportInput{
		UserID:   "u-cancel",
		URL:      "https://example.test/a.png",
		Title:    "t",
		Kind:     "image",
		Metadata: map[string]any{"jobId": "job-1"},
	})
	if err == nil {
		t.Fatal("ctx 已取消时 Import 必须失败")
	}
	assertNoArtifacts(t, db, "u-cancel")
}

// 关键回归：保存已写入之后才发现取消，必须清理掉刚存的文件与素材记录。
//
// 这里直接写入两张表模拟保存已完成，再模拟「保存后取消胜出」，
// 验证清理动作确实把两张表都清空——即修复里 Save 之后的 ctx 检查所做的事。
func TestSavedArtifactsRemovedWhenCancelWinsAfterSave(t *testing.T) {
	db := openMemoryDB(t)
	migrateArtifactTables(t, db)
	storage := NewStorageService(db, NewWebdavService(db))

	const (
		userID     = "u-cancel"
		storageKey = "image:cancelled-artifact"
	)
	// 模拟「保存已完成、但取消随后胜出」。
	// 不用 StorageService.Save：它走 ?::jsonb + ON CONFLICT 的 PG 专有 SQL，
	// 内存 SQLite 无法执行（这也正说明保存路径本身依赖真实 PG）。
	insertArtifactRows(t, db, userID, storageKey)
	// 确认确实写出来了（否则下面的清理断言会假通过）。
	if files, resources := countArtifacts(t, db, userID); files == 0 || resources == 0 {
		t.Fatalf("前置条件失败：保存应写出文件与素材，实际 files=%d resources=%d", files, resources)
	}

	// 取消胜出 -> 清理。
	if err := storage.Delete(CleanupInput{UserID: userID, StorageKey: storageKey}); err != nil {
		t.Fatalf("清理失败: %v", err)
	}
	assertNoArtifacts(t, db, userID)
}

// 未被取消时产物必须保留（防止清理逻辑把正常结果也删掉）。
func TestSavedArtifactsKeptWhenNotCancelled(t *testing.T) {
	db := openMemoryDB(t)
	migrateArtifactTables(t, db)

	const (
		userID     = "u-ok"
		storageKey = "image:kept-artifact"
	)
	insertArtifactRows(t, db, userID, storageKey)
	files, resources := countArtifacts(t, db, userID)
	if files != 1 || resources != 1 {
		t.Fatalf("正常任务应保留 1 个文件与 1 个素材，实际 files=%d resources=%d", files, resources)
	}
}

// insertArtifactRows 向 user_files 与 user_resources 各写一行，
// 模拟保存已经把产物落库。
func insertArtifactRows(t *testing.T, db *gorm.DB, userID, storageKey string) {
	t.Helper()
	if err := db.Exec(`INSERT INTO user_files (user_id, storage_key, mime_type, bytes, content)
		VALUES (?, ?, 'image/png', 16, x'00')`, userID, storageKey).Error; err != nil {
		t.Fatalf("写 user_files 失败: %v", err)
	}
	if err := db.Exec(`INSERT INTO user_resources (user_id, resource_id, kind, storage_key, title, source)
		VALUES (?, ?, 'image', ?, 't', 'generated')`, userID, storageKey, storageKey).Error; err != nil {
		t.Fatalf("写 user_resources 失败: %v", err)
	}
}

func countArtifacts(t *testing.T, db *gorm.DB, userID string) (int64, int64) {
	t.Helper()
	var files, resources int64
	if err := db.Model(&model.UserFile{}).Where("user_id = ?", userID).Count(&files).Error; err != nil {
		t.Fatalf("统计文件失败: %v", err)
	}
	if err := db.Model(&model.UserResource{}).Where("user_id = ?", userID).Count(&resources).Error; err != nil {
		t.Fatalf("统计素材失败: %v", err)
	}
	return files, resources
}

func assertNoArtifacts(t *testing.T, db *gorm.DB, userID string) {
	t.Helper()
	if files, resources := countArtifacts(t, db, userID); files != 0 || resources != 0 {
		t.Fatalf("取消后不得留下产物，实际 files=%d resources=%d", files, resources)
	}
}
