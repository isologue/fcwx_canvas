package service

import (
	"testing"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// 这一组用例锁定复核指出的最后一个窗口：
// 产物已经保存完成，但在「执行结果返回 → 任务结算」之间任务被取消或超时。
//
// 之前只修了「保存函数内部」的取消检查：保存已通过检查、写入了
// user_files / user_resources，随后 runJob 决定退款退出，却没人删这些产物。
// 结果是任务显示 cancelled/failed 且点数已退，用户仍能从素材库拿到内容。
//
// 修复是新增 discardItems：裁决确定为取消/失败时按 result.Items 清理存储记录，
// 并在成功结算后复核最终状态，只有真正 succeeded 才保留产物。

// storageOnlyService 构造只接 db 的 service。
//
// discardItems 只用到 storage.Delete（纯标准 SQL，内存 SQLite 可执行），
// 不碰 PG 专有的 upsert，因此不需要真实数据库。
func storageOnlyService(t *testing.T, db *gorm.DB) *GenerationJobService {
	t.Helper()
	return &GenerationJobService{db: db, storage: NewStorageService(db, NewWebdavService(db))}
}

// seedSavedItem 模拟「产物已保存完成」：两张表各写一行。
func seedSavedItem(t *testing.T, db *gorm.DB, userID, storageKey string) GenerationJobItem {
	t.Helper()
	if err := db.Exec(`INSERT INTO user_files (user_id, storage_key, mime_type, bytes, content)
		VALUES (?, ?, 'image/png', 16, x'00')`, userID, storageKey).Error; err != nil {
		t.Fatalf("写 user_files 失败: %v", err)
	}
	if err := db.Exec(`INSERT INTO user_resources (user_id, resource_id, kind, storage_key, title, source)
		VALUES (?, ?, 'image', ?, 't', 'generated')`, userID, storageKey, storageKey).Error; err != nil {
		t.Fatalf("写 user_resources 失败: %v", err)
	}
	return GenerationJobItem{StorageKey: storageKey, Bytes: 16, MimeType: "image/png", Role: "primary"}
}

// 取消胜出时，已保存的产物必须被清理。
func TestDiscardItemsRemovesSavedArtifacts(t *testing.T) {
	db := openMemoryDB(t)
	migrateArtifactTables(t, db)
	svc := storageOnlyService(t, db)

	const userID = "u-late-cancel"
	item := seedSavedItem(t, db, userID, "image:late-cancel")
	job := &model.GenerationJob{ID: "job-late-cancel", UserID: userID}

	if files, resources := countArtifacts(t, db, userID); files != 1 || resources != 1 {
		t.Fatalf("前置条件失败：应有 1 文件 1 素材，实际 files=%d resources=%d", files, resources)
	}

	svc.discardItems(job, []GenerationJobItem{item})
	assertNoArtifacts(t, db, userID)
}

// 多产物（主文件 + ZIP）必须全部清理，不能只删第一个。
func TestDiscardItemsRemovesAllItems(t *testing.T) {
	db := openMemoryDB(t)
	migrateArtifactTables(t, db)
	svc := storageOnlyService(t, db)

	const userID = "u-multi"
	primary := seedSavedItem(t, db, userID, "file:primary")
	zip := seedSavedItem(t, db, userID, "file:zip")

	job := &model.GenerationJob{ID: "job-multi", UserID: userID}
	svc.discardItems(job, []GenerationJobItem{primary, zip})
	assertNoArtifacts(t, db, userID)
}

// 空 StorageKey 不能误删别的记录，也不能 panic。
func TestDiscardItemsIgnoresEmptyKeys(t *testing.T) {
	db := openMemoryDB(t)
	migrateArtifactTables(t, db)
	svc := storageOnlyService(t, db)

	const userID = "u-keep"
	// 这条属于正常产物，不应被空 key 的清理波及。
	seedSavedItem(t, db, userID, "image:keep-me")
	job := &model.GenerationJob{ID: "job-keep", UserID: userID}

	svc.discardItems(job, []GenerationJobItem{{StorageKey: ""}, {StorageKey: "   "}})
	files, resources := countArtifacts(t, db, userID)
	if files != 1 || resources != 1 {
		t.Fatalf("空 key 不应误删其它产物，实际 files=%d resources=%d", files, resources)
	}
}

// 取消在保存完成后发生：主动停止不退点，消费标记已结算，未交付的部分产物清理干净。
func TestCancelAfterSaveRemovesArtifactsAndKeepsCharge(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	item := seedSavedItem(t, db, job.UserID, "image:race-cancel")

	// 取消胜出：落 cancelled 终态并保留消费（不退款）。
	if err := svc.finish(job, model.JobStatusCancelled, "已取消，点数不予退回", nil, model.JobStatusRunning); err != nil {
		t.Fatalf("取消结算失败: %v", err)
	}
	// runJob 在取消分支调用的就是这个清理动作。
	svc.discardItems(job, []GenerationJobItem{item})

	finalStatus, refunded, settledSuccess := jobStatusAndCredit(t, db, job.ID)
	if finalStatus != model.JobStatusCancelled {
		t.Fatalf("终态应为 cancelled，实际 %s", finalStatus)
	}
	if refunded || !settledSuccess {
		t.Fatalf("主动取消应保留消费并标记已结算，实际 refunded=%v settledSuccess=%v", refunded, settledSuccess)
	}
	if balance := readBalance(t, db, job.UserID); balance != 800 {
		t.Fatalf("主动取消不退款，余额应保持 800，实际 %d", balance)
	}
	var refunds int64
	if err := db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND type = ?", job.UserID, model.CreditTypeRefund).
		Count(&refunds).Error; err != nil {
		t.Fatalf("统计退款失败: %v", err)
	}
	if refunds != 0 {
		t.Fatalf("主动取消不应产生退款流水，实际 %d", refunds)
	}
	assertNoArtifacts(t, db, job.UserID)
}

// 超时在保存完成后发生：终态 failed、退款恰好一次、产物清理干净。
func TestTimeoutAfterSaveRemovesArtifactsAndRefundsOnce(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	item := seedSavedItem(t, db, job.UserID, "image:race-timeout")

	// 自动超时走 needsTimeoutSettlement 的失败结算。
	if err := svc.finish(job, model.JobStatusFailed, "生成超时，点数已退回", nil, model.JobStatusRunning); err != nil {
		t.Fatalf("超时结算失败: %v", err)
	}
	svc.discardItems(job, []GenerationJobItem{item})

	finalStatus, refunded, settledSuccess := jobStatusAndCredit(t, db, job.ID)
	if finalStatus != model.JobStatusFailed {
		t.Fatalf("终态应为 failed，实际 %s", finalStatus)
	}
	if !refunded || settledSuccess {
		t.Fatalf("应已退款且未按成功结算，实际 refunded=%v settledSuccess=%v", refunded, settledSuccess)
	}
	if balance := readBalance(t, db, job.UserID); balance != 900 {
		t.Fatalf("退点后余额应为 900，实际 %d", balance)
	}
	var refunds int64
	if err := db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND type = ?", job.UserID, model.CreditTypeRefund).
		Count(&refunds).Error; err != nil {
		t.Fatalf("统计退款失败: %v", err)
	}
	if refunds != 1 {
		t.Fatalf("退款应恰好 1 条，实际 %d", refunds)
	}
	assertNoArtifacts(t, db, job.UserID)
}

// 取消抢先于成功结算：产物仍须清理，且不会重复退款。
func TestCancelWinsBeforeSuccessSettlementRemovesArtifacts(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	item := seedSavedItem(t, db, job.UserID, "image:race-priority")

	// 取消先落库：保留消费、不退款。
	if err := svc.finish(job, model.JobStatusCancelled, "已取消，点数不予退回", nil, model.JobStatusRunning); err != nil {
		t.Fatalf("取消结算失败: %v", err)
	}
	// 随后执行协程按成功结算：条件更新落败，不该改状态、也不该再退点。
	res := &jobResult{Items: []GenerationJobItem{item}}
	if err := svc.finish(job, model.JobStatusSucceeded, "", res, model.JobStatusRunning); err != nil {
		t.Fatalf("成功结算应静默落败而不是报错: %v", err)
	}

	finalStatus, refunded, settledSuccess := jobStatusAndCredit(t, db, job.ID)
	if finalStatus != model.JobStatusCancelled {
		t.Fatalf("取消应胜出，终态应为 cancelled，实际 %s", finalStatus)
	}
	if refunded || !settledSuccess {
		t.Fatalf("主动取消应保留消费并标记已结算，实际 refunded=%v settledSuccess=%v", refunded, settledSuccess)
	}
	if balance := readBalance(t, db, job.UserID); balance != 800 {
		t.Fatalf("主动取消不退款，余额应保持 800，实际 %d", balance)
	}
	// 成功结算落败后，runJob 会用最终状态复核并清理产物。
	svc.discardItems(job, res.Items)
	assertNoArtifacts(t, db, job.UserID)

	var refunds int64
	if err := db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND type = ?", job.UserID, model.CreditTypeRefund).
		Count(&refunds).Error; err != nil {
		t.Fatalf("统计退款失败: %v", err)
	}
	if refunds != 0 {
		t.Fatalf("主动取消不应产生退款流水，实际 %d", refunds)
	}
}
