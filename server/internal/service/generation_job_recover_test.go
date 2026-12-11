package service

import (
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// 重启恢复的回归。
//
// 缺陷背景：产物已保存、成功结算因数据库错误回滚，此时进程重启。
// 旧逻辑只按「有没有上游任务地址」分流：没有地址就当作中断任务，标失败并退款，
// 但它拿不到产物键，也不清理产物——结果是点数退了，用户仍能从素材库拿到内容。
//
// 修复后：结算前先把产物键落库；重启时按产物键分流——
//   - 产物齐全：补成功结算，用户拿结果、点数不变（不退款）；
//   - 产物缺失：按失败退款并清理残留，保证「退款」与「结果」不会同时存在；
//   - 结算写入仍失败：保持 running，下次启动再试（此时已扣点、产物可访问，不是资损）。

// persistRecoverableResult 模拟「产物已保存、产物键已落库，但结算没成功」的任务。
func persistRecoverableResult(t *testing.T, db *gorm.DB, job *model.GenerationJob, keys ...string) {
	t.Helper()
	items := make([]GenerationJobItem, 0, len(keys))
	for _, key := range keys {
		items = append(items, GenerationJobItem{StorageKey: key, Bytes: 16, MimeType: "image/png", Role: "primary"})
	}
	raw, err := json.Marshal(items)
	if err != nil {
		t.Fatalf("序列化产物键失败: %v", err)
	}
	if err := db.Model(&model.GenerationJob{}).Where("id = ?", job.ID).
		Updates(map[string]any{
			"result_storage_keys": json.RawMessage(raw),
			"result_kind":         model.JobKindImage,
		}).Error; err != nil {
		t.Fatalf("写入产物键失败: %v", err)
	}
	// 让内存里的 job 也带上，恢复逻辑从 DB 读，这里只是保持一致。
	job.ResultStorageKeys = json.RawMessage(raw)
	job.ResultKind = model.JobKindImage
}

// 产物齐全：重启补成功结算，不退款，产物保留。
func TestRecoverInterruptedSettlesSuccessAndKeepsArtifacts(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	insertArtifactRows(t, db, job.UserID, "image:recover-ok")
	persistRecoverableResult(t, db, job, "image:recover-ok")

	svc.recoverInterrupted()

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)

	t.Logf("status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d",
		status, refunded, settled, refunds, balance, files, resources)

	if status != model.JobStatusSucceeded {
		t.Fatalf("产物齐全时应补成功结算，实际状态 %s", status)
	}
	if refunded || refunds != 0 {
		t.Fatalf("补成功结算不应退款，实际 refunded=%v 退款流水=%d", refunded, refunds)
	}
	if !settled {
		t.Fatal("应标记按成功结算")
	}
	if balance != 800 {
		t.Fatalf("已扣点数不应变化，应为 800，实际 %d", balance)
	}
	if files != 1 || resources != 1 {
		t.Fatalf("产物应保留，实际 files=%d resources=%d", files, resources)
	}
}

// 产物缺失：重启按失败退款，并清理留下来的那部分，避免「退了款还能拿到结果」。
func TestRecoverInterruptedRefundsAndCleansWhenArtifactsMissing(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	// 只存下了第一个产物，第二个缺失：恢复时判定结果不完整。
	insertArtifactRows(t, db, job.UserID, "image:recover-part")
	persistRecoverableResult(t, db, job, "image:recover-part", "image:recover-missing")

	svc.recoverInterrupted()

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)

	t.Logf("status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d",
		status, refunded, settled, refunds, balance, files, resources)

	if status != model.JobStatusFailed {
		t.Fatalf("产物不完整时应按失败结算，实际状态 %s", status)
	}
	if !refunded || settled {
		t.Fatalf("应已退款且未按成功结算，实际 refunded=%v settled=%v", refunded, settled)
	}
	if refunds != 1 {
		t.Fatalf("退款流水应恰好 1 条，实际 %d", refunds)
	}
	if balance != 900 {
		t.Fatalf("退款后余额应为 900，实际 %d", balance)
	}
	// 核心断言：退款后不得留下任何产物。
	if files != 0 || resources != 0 {
		t.Fatalf("退款后应清理残留产物，实际 files=%d resources=%d", files, resources)
	}
}

// 重启时结算写入仍然失败：保持 running、保留产物，不当成资损。
func TestRecoverInterruptedKeepsRunningWhenSettlementStillFails(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	insertArtifactRows(t, db, job.UserID, "image:recover-db-down")
	persistRecoverableResult(t, db, job, "image:recover-db-down")
	injectCreditTransactionUpdateError(t, db, 0, true)

	svc.recoverInterrupted()

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)

	t.Logf("status=%s refunded=%v settled=%v refunds=%d files=%d resources=%d",
		status, refunded, settled, refunds, files, resources)

	if status != model.JobStatusRunning {
		t.Fatalf("结算仍失败时应保持 running 等下次启动，实际 %s", status)
	}
	if refunded || settled || refunds != 0 {
		t.Fatalf("数据库不可用时不得出现结算标记，实际 refunded=%v settled=%v 退款流水=%d", refunded, settled, refunds)
	}
	if files != 1 || resources != 1 {
		t.Fatalf("结算未生效时不得删除产物，实际 files=%d resources=%d", files, resources)
	}
}

// 既没有产物键也没有上游地址：维持原语义，按失败退款。
func TestRecoverInterruptedFailsJobWithoutArtifactsOrTask(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	svc.recoverInterrupted()

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)

	t.Logf("status=%s refunded=%v settled=%v refunds=%d balance=%d",
		status, refunded, settled, refunds, balance)

	if status != model.JobStatusFailed {
		t.Fatalf("无法续作的任务应判失败，实际 %s", status)
	}
	if !refunded || settled || refunds != 1 || balance != 900 {
		t.Fatalf("应退款一次且未按成功结算，实际 refunded=%v settled=%v refunds=%d balance=%d",
			refunded, settled, refunds, balance)
	}
}

// insertArtifactWithJob 写一条带任务归属的产物，模拟真实保存：job_id 与文件内容同事务落库。
func insertArtifactWithJob(t *testing.T, db *gorm.DB, userID, jobID, storageKey string) {
	t.Helper()
	if err := db.Exec(`INSERT INTO user_files (user_id, storage_key, mime_type, bytes, content, job_id)
		VALUES (?, ?, 'image/png', 16, x'00', ?)`, userID, storageKey, jobID).Error; err != nil {
		t.Fatalf("写 user_files 失败: %v", err)
	}
	if err := db.Exec(`INSERT INTO user_resources (user_id, resource_id, kind, storage_key, title, source)
		VALUES (?, ?, 'image', ?, 't', 'generated')`, userID, storageKey, storageKey).Error; err != nil {
		t.Fatalf("写 user_resources 失败: %v", err)
	}
}

// 产物已落库、产物键还没落库时崩溃：按 job_id 反查得到产物，退款并清理。
//
// 这是 persistResult 失败或崩溃窗口的收口：既然拿不到产物键，就无法确认产物是否完整，
// 按成功结算会变成「扣了点只交付一部分」；退款则必须把产物一并删掉，
// 否则用户退款后仍能从素材库/文件记录拿到结果。
func TestRecoverInterruptedRefundsAndCleansArtifactsFoundByJobID(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	// 任务记录上没有任何产物键（结算回滚、persistResult 也未成功）。
	insertArtifactWithJob(t, db, job.UserID, job.ID, "image:orphan-a")
	insertArtifactWithJob(t, db, job.UserID, job.ID, "image:orphan-b")

	svc.recoverInterrupted()

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)

	t.Logf("status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d",
		status, refunded, settled, refunds, balance, files, resources)

	if status != model.JobStatusFailed {
		t.Fatalf("产物键缺失、无法验证完整时应按失败结算，实际 %s", status)
	}
	if !refunded || settled || refunds != 1 || balance != 900 {
		t.Fatalf("应退款一次且未按成功结算，实际 refunded=%v settled=%v refunds=%d balance=%d",
			refunded, settled, refunds, balance)
	}
	// 核心断言：退款后不得留下任何产物，否则就是退款后还能白拿结果。
	if files != 0 || resources != 0 {
		t.Fatalf("退款后应清理按 job_id 反查到的产物，实际 files=%d resources=%d", files, resources)
	}
}

// 正常成功任务要把 job_id 写进产物行：这是重启反查的凭据，不能只在结算时才有。
func TestGenerationJobStampsJobIDOnSavedArtifacts(t *testing.T) {
	svc, job, _, ctx, cancel := wireFileJob(t, "success")
	done := runFileJob(t, svc, job, ctx, cancel)
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("runJob 未结束")
	}

	status, _, _ := jobStatusAndCredit(t, svc.db, job.ID)
	if status != model.JobStatusSucceeded {
		t.Fatalf("前置任务应成功，实际 %s", status)
	}

	var rows []struct {
		StorageKey string
		JobID      string
	}
	if err := svc.db.Model(&model.UserFile{}).
		Select("storage_key, job_id").
		Where("user_id = ?", job.UserID).
		Find(&rows).Error; err != nil {
		t.Fatalf("读取产物失败: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("文件产物应有 2 条，实际 %d 条", len(rows))
	}
	for _, row := range rows {
		if row.JobID != job.ID {
			t.Fatalf("产物 %s 的 job_id 应为 %s，实际 %q", row.StorageKey, job.ID, row.JobID)
		}
	}
}

// injectUserFileQueryError 让 user_files 的查询失败（模拟反查时数据库出错）。
// failFirst 只让前 failFirst 次失败，返回的函数可提前移除注入，方便后续断言。
func injectUserFileQueryError(t *testing.T, db *gorm.DB, failFirst int) func() {
	t.Helper()
	const name = "test_user_file_query_error"
	var seen atomic.Int64
	if err := db.Callback().Query().Before("gorm:query").Register(name, func(tx *gorm.DB) {
		if !isUserFileQuery(tx) {
			return
		}
		if int(seen.Add(1)) <= failFirst {
			tx.AddError(errors.New("注入的反查失败"))
		}
	}); err != nil {
		t.Fatalf("注册注入回调失败: %v", err)
	}
	return func() { _ = db.Callback().Query().Remove(name) }
}

func isUserFileQuery(tx *gorm.DB) bool {
	if tx.Statement.Schema != nil && tx.Statement.Schema.Table == "user_files" {
		return true
	}
	return tx.Statement.Table == "user_files"
}

// 反查产物时数据库报错：不能当成「没有产物」去退款，任务应保持 running 等下次恢复。
func TestRecoverInterruptedKeepsRunningWhenArtifactLookupFails(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	insertArtifactWithJob(t, db, job.UserID, job.ID, "image:lookup-fail")

	stop := injectUserFileQueryError(t, db, 1)
	svc.recoverInterrupted()
	stop()

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)

	t.Logf("status=%s refunded=%v settled=%v refunds=%d files=%d resources=%d",
		status, refunded, settled, refunds, files, resources)

	if status != model.JobStatusRunning {
		t.Fatalf("反查失败时应保持 running 等下次恢复，实际 %s", status)
	}
	if refunded || settled || refunds != 0 {
		t.Fatalf("反查失败时不得退款，实际 refunded=%v settled=%v 退款流水=%d", refunded, settled, refunds)
	}
	// 产物也不能动：这批文件可能就是完整结果，等下次恢复再判。
	if files != 1 || resources != 1 {
		t.Fatalf("反查失败时不得清理产物，实际 files=%d resources=%d", files, resources)
	}
}

// 产物完整性校验查询失败：同样不能当「产物缺失」退款。
func TestRecoverInterruptedKeepsRunningWhenCompletenessCheckFails(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	insertArtifactRows(t, db, job.UserID, "image:check-fail")
	persistRecoverableResult(t, db, job, "image:check-fail")

	stop := injectUserFileQueryError(t, db, 1)
	svc.recoverInterrupted()
	stop()

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)

	t.Logf("status=%s refunded=%v settled=%v refunds=%d files=%d resources=%d",
		status, refunded, settled, refunds, files, resources)

	if status != model.JobStatusRunning {
		t.Fatalf("校验失败时应保持 running 等下次恢复，实际 %s", status)
	}
	if refunded || settled || refunds != 0 {
		t.Fatalf("校验失败时不得退款，实际 refunded=%v settled=%v 退款流水=%d", refunded, settled, refunds)
	}
	if files != 1 || resources != 1 {
		t.Fatalf("校验失败时不得清理产物，实际 files=%d resources=%d", files, resources)
	}
}

// blockUserFileDelete 用 SQLite 触发器挡住 user_files 的删除，模拟删库失败。
func blockUserFileDelete(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := db.Exec(`CREATE TRIGGER block_user_files_delete BEFORE DELETE ON user_files
		BEGIN SELECT RAISE(ABORT, '注入的删除失败'); END`).Error; err != nil {
		t.Fatalf("建触发器失败: %v", err)
	}
}

func unblockUserFileDelete(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := db.Exec(`DROP TRIGGER block_user_files_delete`).Error; err != nil {
		t.Fatalf("删触发器失败: %v", err)
	}
}

func cleanupPending(t *testing.T, db *gorm.DB, jobID string) bool {
	t.Helper()
	var pending bool
	if err := db.Model(&model.GenerationJob{}).Where("id = ?", jobID).
		Select("cleanup_pending").Scan(&pending).Error; err != nil {
		t.Fatalf("读取待清理标记失败: %v", err)
	}
	return pending
}

// 退款成功但产物删除失败：标记要留住，下次启动必须重试清理，且不能重复退款。
//
// 退款在事务里提交，产物删除在事务之外。删除失败时任务已是 failed，
// 主恢复流程只扫 queued/running，永远不会再碰它——没有标记就永久留下「已退款仍有产物」。
func TestRecoverInterruptedRetriesCleanupAfterDeleteFailure(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))

	insertArtifactWithJob(t, db, job.UserID, job.ID, "image:cleanup-retry")

	// 第一次恢复：退款成功，但删 user_files 被挡下来。
	blockUserFileDelete(t, db)
	svc.recoverInterrupted()
	unblockUserFileDelete(t, db)

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)
	pending := cleanupPending(t, db, job.ID)

	t.Logf("第一次恢复 status=%s refunded=%v settled=%v refunds=%d files=%d resources=%d pending=%v",
		status, refunded, settled, refunds, files, resources, pending)

	if status != model.JobStatusFailed || !refunded || refunds != 1 {
		t.Fatalf("应已退款落 failed，实际 status=%s refunded=%v refunds=%d", status, refunded, refunds)
	}
	if files != 1 {
		t.Fatalf("删除失败时产物应仍在（用于验证重试），实际 files=%d", files)
	}
	if !pending {
		t.Fatal("删除失败必须留下待清理标记，否则下次启动不会重试")
	}

	// 第二次恢复：删除故障解除，重试清理应当把残留清掉，且不重复退款。
	svc.recoverInterrupted()

	status, refunded, settled = jobStatusAndCredit(t, db, job.ID)
	files, resources = countArtifacts(t, db, job.UserID)
	refunds = refundRows(t, db, job.UserID)
	balance := readBalance(t, db, job.UserID)
	pending = cleanupPending(t, db, job.ID)

	t.Logf("第二次恢复 status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d pending=%v",
		status, refunded, settled, refunds, balance, files, resources, pending)

	if files != 0 || resources != 0 {
		t.Fatalf("故障解除后应清空残留产物，实际 files=%d resources=%d", files, resources)
	}
	if refunds != 1 || balance != 900 {
		t.Fatalf("重试清理不得重复退款，实际 refunds=%d balance=%d", refunds, balance)
	}
	if pending {
		t.Fatal("清理成功后应清掉待清理标记")
	}
	if status != model.JobStatusFailed || settled {
		t.Fatalf("终态不应被改动，实际 status=%s settled=%v", status, settled)
	}
}
