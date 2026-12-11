package service

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// 成功结算事务失败时的行为回归。
//
// 缺陷背景：成功结算用的是「status 仍是 running」的条件更新。如果这个事务因为数据库
// 错误回滚，任务会停在 running——既没结算成功，也没退点。此前 `runJob` 在结算后复核
// 状态，把「不是 succeeded」一律当成「结算未生效」并删除已保存产物，于是用户
// 「既拿不到结果又损失点数」，而且任务不会自动重试结算。
//
// 修复后按三种终态分流：succeeded 保留产物；failed/cancelled 清理产物；
// running 说明结算没生效，先补失败结算把点数退回，确认终态后才清理。
// 补结算多次仍失败时保留产物，至少不让人连结果都拿不到。

// injectCreditTransactionUpdateError 让 credit_transactions 的 UPDATE 失败。
//
// failFirst > 0 时只让前 failFirst 次失败（模拟瞬时错误）；always 为真时每次都失败
// （模拟数据库持续不可用）。这里只注入测试夹具，产品代码不改。
func injectCreditTransactionUpdateError(t *testing.T, db *gorm.DB, failFirst int, always bool) {
	t.Helper()
	var seen atomic.Int64
	err := db.Callback().Update().Before("gorm:update").Register("test_credit_tx_update_error", func(tx *gorm.DB) {
		if !isCreditTransactionUpdate(tx) {
			return
		}
		n := seen.Add(1)
		if always || int(n) <= failFirst {
			// 回调里不能 Fatalf（可能在执行协程），只把错误挂到当前语句上。
			tx.AddError(errors.New("注入的结算写入失败"))
		}
	})
	if err != nil {
		t.Fatalf("注册注入回调失败: %v", err)
	}
}

func isCreditTransactionUpdate(tx *gorm.DB) bool {
	if tx.Statement.Schema != nil && tx.Statement.Schema.Table == "credit_transactions" {
		return true
	}
	return tx.Statement.Table == "credit_transactions"
}

// 一次性结算错误：补失败结算退点成功，任务落 failed、退款恰一次、产物清理。
func TestSettlementDBErrorFallsBackToRefundAndDiscardsArtifacts(t *testing.T) {
	svc, job, fixture, ctx, cancel := wireFileJob(t, "success")
	injectCreditTransactionUpdateError(t, svc.db, 1, false)

	done := runFileJob(t, svc, job, ctx, cancel)
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("runJob 未结束")
	}

	status, refunded, settled := jobStatusAndCredit(t, svc.db, job.ID)
	files, resources := countArtifacts(t, svc.db, job.UserID)
	balance := readBalance(t, svc.db, job.UserID)
	refunds := refundRows(t, svc.db, job.UserID)

	t.Logf("status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d downloads=%d/%d",
		status, refunded, settled, refunds, balance, files, resources,
		fixture.primary.Load(), fixture.zip.Load())

	if status != model.JobStatusFailed {
		t.Fatalf("结算失败后应补失败结算，终态为 failed，实际 %s", status)
	}
	if !refunded || settled {
		t.Fatalf("应已退款且未按成功结算，实际 refunded=%v settled=%v", refunded, settled)
	}
	if refunds != 1 {
		t.Fatalf("退款流水应恰好 1 条，实际 %d 条", refunds)
	}
	if balance != 900 {
		t.Fatalf("退款后余额应为 900，实际 %d", balance)
	}
	// 已按失败结算退点，产物不该再留给用户。
	if files != 0 || resources != 0 {
		t.Fatalf("退款后应清理产物，实际 files=%d resources=%d", files, resources)
	}
}

// 持续的结算错误：补结算也失败时，绝不能删产物、也不能伪造成终态。
//
// 这是本缺陷最坏的分支——数据库持续不可用，既退不了点也结算不了成功。
// 此时保留产物至少让用户还拿得到结果；任务保持 running 交由恢复流程处理。
func TestSettlementDBErrorKeepsArtifactsWhenRefundCannotSettle(t *testing.T) {
	svc, job, _, ctx, cancel := wireFileJob(t, "success")
	injectCreditTransactionUpdateError(t, svc.db, 0, true)

	done := runFileJob(t, svc, job, ctx, cancel)
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("runJob 未结束")
	}

	status, refunded, settled := jobStatusAndCredit(t, svc.db, job.ID)
	files, resources := countArtifacts(t, svc.db, job.UserID)
	balance := readBalance(t, svc.db, job.UserID)
	refunds := refundRows(t, svc.db, job.UserID)

	t.Logf("status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d",
		status, refunded, settled, refunds, balance, files, resources)

	if status != model.JobStatusRunning {
		t.Fatalf("结算与补结算都失败时必须保持 running（不能伪造终态），实际 %s", status)
	}
	if refunded || settled {
		t.Fatalf("数据库不可用时不应出现结算标记，实际 refunded=%v settled=%v", refunded, settled)
	}
	if refunds != 0 {
		t.Fatalf("无法写库时不应产生退款流水，实际 %d 条", refunds)
	}
	if balance != 800 {
		t.Fatalf("余额应保持扣费后的 800，实际 %d", balance)
	}
	// 核心断言：结算没生效时删产物会让用户两头落空，必须保留。
	if files == 0 || resources == 0 {
		t.Fatalf("结算未生效时不得删除产物，实际 files=%d resources=%d", files, resources)
	}
}
