package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// 这一组用例覆盖「任务终态与点数结算」的竞态：
//
// 外部复核连续三轮都在这里是挑出问题——先修主路径、再被指出同一函数里
// 另一条分流分支仍然漏结算。这些分支（排队取消 vs 认领、用户取消 vs 自动超时、
// 成功结算 vs 取消抢先）原先只能在容器里手工构造时序验证，无法在测试里复现，
// 于是每次改完「正常路径」看起来都对。
//
// 这里用内存 SQLite 把 finish 的真实 SQL 语义（特别是 Where("status IN ?")
// 条件更新与 RowsAffected 判定）跑起来，让结算裁决成为可回归的契约：
// 无论从哪条分支进入，都必须满足「任务终态唯一、点数只动一次」。

// newSettlementDB 建一个只含结算所需三张表的内存库。
func newSettlementDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := openMemoryDB(t)
	if err := db.AutoMigrate(&model.GenerationJob{}, &model.CreditTransaction{}, &model.User{}); err != nil {
		t.Fatalf("建表失败: %v", err)
	}
	return db
}

// seedChargedJob 准备一个已扣点、状态为 status 的任务。
// 返回的 service 只接 db（logs 为 nil，writeCallLog 会直接返回）。
func seedChargedJob(t *testing.T, db *gorm.DB, status string, chargeSkipped bool) (*GenerationJobService, *model.GenerationJob) {
	t.Helper()
	const (
		userID    = "u-settlement"
		requestID = "req-settlement"
	)
	// 余额是「已经扣过这 100 点之后」的值：扣费流程先减余额再写流水，
	// 夹具必须与之一致，否则退款后的余额断言会算错。
	if err := db.Create(&model.User{ID: userID, Username: "settle", PasswordHash: "x", CreditBalance: 800}).Error; err != nil {
		t.Fatalf("建用户失败: %v", err)
	}
	// 一次成功消费 100 点：amount 为负，退款时取 -amount。
	if err := db.Create(&model.CreditTransaction{
		ID: "tx-settlement", UserID: userID, Amount: -100,
		Type: model.CreditTypeConsume, Reason: "gpt-image-2",
		RequestID: ptrTo(requestID),
	}).Error; err != nil {
		t.Fatalf("建流水失败: %v", err)
	}
	job := &model.GenerationJob{
		ID: "job-settlement", UserID: userID, UserRole: "user",
		Kind: model.JobKindImage, Model: "gpt-image-2",
		Status: status, ChargeRequestID: requestID, ChargeSkipped: chargeSkipped,
	}
	if err := db.Create(job).Error; err != nil {
		t.Fatalf("建任务失败: %v", err)
	}
	return &GenerationJobService{db: db}, job
}

func ptrTo(v string) *string { return &v }

// jobStatusAndCredit 读回任务终态与该请求的结算状态。
func jobStatusAndCredit(t *testing.T, db *gorm.DB, jobID string) (string, bool, bool) {
	t.Helper()
	var job model.GenerationJob
	if err := db.Where("id = ?", jobID).First(&job).Error; err != nil {
		t.Fatalf("读任务失败: %v", err)
	}
	var tx model.CreditTransaction
	err := db.Where("request_id = ?", job.ChargeRequestID).First(&tx).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return job.Status, false, false
	}
	if err != nil {
		t.Fatalf("读流水失败: %v", err)
	}
	return job.Status, tx.Refunded, tx.SettledSuccess
}

// 成功结算必须带 expectStatus=running：任务一旦已被取消落库，成功结算不能命中，
// 否则会出现「已退款又按成功扣费」。
func TestSettleSuccessRefusedAfterCancel(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusCancelled, false)

	if err := svc.finish(job, model.JobStatusSucceeded, "", nil, model.JobStatusRunning); err != nil {
		t.Fatalf("结算返回错误: %v", err)
	}
	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	if status != model.JobStatusCancelled {
		t.Fatalf("取消后不应被改成成功，实际 %s", status)
	}
	if settled {
		t.Fatal("取消后不应标记结算成功（否则用户被白扣）")
	}
	if refunded {
		t.Fatal("本用例只验证「不误结算」；退款状态由 specifically 退款用例覆盖")
	}
}

// 反过来：成功先落库后，取消/失败结算不能命中，否则会把已成功的单退掉。
func TestRefundRefusedAfterSucceeded(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	// 先真的成功结算一次，settled_success 才会置位，
	// 之后任何失败/取消结算都必须被拒（否则用户能靠主动报 failed 套现）。
	if err := svc.finish(job, model.JobStatusSucceeded, "", nil, model.JobStatusRunning); err != nil {
		t.Fatalf("成功结算返回错误: %v", err)
	}
	if err := svc.finish(job, model.JobStatusFailed, "生成超时，点数已退回", nil); err != nil {
		t.Fatalf("失败结算返回错误: %v", err)
	}
	status, _, settled := jobStatusAndCredit(t, db, job.ID)
	if status != model.JobStatusSucceeded {
		t.Fatalf("成功后不应被改成失败，实际 %s", status)
	}
	if !settled {
		t.Fatal("成功结算应保持 settled_success=true")
	}
}

// 失败结算（超时分支）必须真的把点数退回，且只退一次。
func TestTimeoutSettlementRefundsExactlyOnce(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)

	for i := 0; i < 3; i++ {
		if err := svc.finish(job, model.JobStatusFailed, "生成超时，点数已退回", nil, model.JobStatusRunning); err != nil {
			t.Fatalf("第 %d 次结算返回错误: %v", i+1, err)
		}
	}
	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	if status != model.JobStatusFailed {
		t.Fatalf("超时应结算为 failed，实际 %s", status)
	}
	if !refunded {
		t.Fatal("超时必须退回点数，否则任务永久停在 running 且不退点")
	}
	if settled {
		t.Fatal("失败结算不应标记 settled_success")
	}

	var user model.User
	if err := db.Where("id = ?", job.UserID).First(&user).Error; err != nil {
		t.Fatalf("读用户失败: %v", err)
	}
	// 扣费后余额 800，退一次回到 900（扣费前）；重复结算不能再涨。
	if user.CreditBalance != 900 {
		t.Fatalf("余额应恰好回到 900（只退一次），实际 %d", user.CreditBalance)
	}

	var refunds int64
	if err := db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND type = ?", job.UserID, model.CreditTypeRefund).
		Count(&refunds).Error; err != nil {
		t.Fatalf("统计退款流水失败: %v", err)
	}
	if refunds != 1 {
		t.Fatalf("退款流水应恰好 1 条，实际 %d", refunds)
	}
}

// BYOK 或已跳过扣点的任务失败时不能退点（本来就没扣，退点等于白送）。
func TestChargeSkippedJobDoesNotRefund(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, true)

	if err := svc.finish(job, model.JobStatusFailed, "上游报错", nil, model.JobStatusRunning); err != nil {
		t.Fatalf("结算返回错误: %v", err)
	}
	status, refunded, _ := jobStatusAndCredit(t, db, job.ID)
	if status != model.JobStatusFailed {
		t.Fatalf("应结算为 failed，实际 %s", status)
	}
	if refunded {
		t.Fatal("跳过扣点的任务不应退点")
	}
}

// 条件更新必须允许 queued 直接结算（排队超时/排队取消），不能被 running 条件卡住。
func TestFinishAllowsQueuedByDefault(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusQueued, false)

	if err := svc.finish(job, model.JobStatusFailed, "队列等待超时，点数已退回", nil); err != nil {
		t.Fatalf("结算返回错误: %v", err)
	}
	status, refunded, _ := jobStatusAndCredit(t, db, job.ID)
	if status != model.JobStatusFailed {
		t.Fatalf("排队任务应能结算为 failed，实际 %s", status)
	}
	if !refunded {
		t.Fatal("排队超时必须退点")
	}
}

// 已成功结算的任务再次失败结算必须被拒，避免「成功后主动报 failed 套现」。
func TestRefundRefusedWhenAlreadySettledSuccess(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusSucceeded, false)
	if err := svc.finish(job, model.JobStatusSucceeded, "", nil, model.JobStatusRunning); err != nil {
		t.Fatalf("成功结算返回错误: %v", err)
	}
	before := readBalance(t, db, job.UserID)
	if err := svc.finish(job, model.JobStatusFailed, "生成任务失败，点数已退回", nil); err != nil {
		t.Fatalf("再次结算返回错误: %v", err)
	}
	if after := readBalance(t, db, job.UserID); after != before {
		t.Fatalf("已成功结算的任务不能再退款，余额 %d -> %d", before, after)
	}
}

func readBalance(t *testing.T, db *gorm.DB, userID string) int64 {
	t.Helper()
	var user model.User
	if err := db.Where("id = ?", userID).First(&user).Error; err != nil {
		t.Fatalf("读用户失败: %v", err)
	}
	return user.CreditBalance
}

// needsTimeoutSettlement 决定 runJob 在 ctx 结束后是否补结算：
// 只有自动超时需要，用户取消已由取消接口先落终态。
func TestTimeoutSettlementPredicateCoversWrappedErrors(t *testing.T) {
	if !needsTimeoutSettlement(context.DeadlineExceeded) {
		t.Fatal("DeadlineExceeded 必须触发超时结算")
	}
	if !needsTimeoutSettlement(errors.Join(errors.New("执行中断"), context.DeadlineExceeded)) {
		t.Fatal("包装后的 DeadlineExceeded 也必须识别")
	}
	if needsTimeoutSettlement(context.Canceled) {
		t.Fatal("Canceled 不应触发超时结算")
	}
	if needsTimeoutSettlement(errors.New("上游返回失败")) {
		t.Fatal("普通错误不应触发超时结算")
	}
	if needsTimeoutSettlement(nil) {
		t.Fatal("nil 不应触发超时结算")
	}
}

// 保底：finish 的默认允许集合必须同时覆盖 queued 与 running，
// 否则排队路径的任务永远结算不了。
func TestFinishDefaultAllowedStatuses(t *testing.T) {
	db := newSettlementDB(t)
	svc, _ := seedChargedJob(t, db, model.JobStatusQueued, false)
	for _, status := range []string{model.JobStatusQueued, model.JobStatusRunning} {
		job := &model.GenerationJob{
			ID: "job-" + status, UserID: "u-settlement", UserRole: "user",
			Kind: model.JobKindImage, Status: status,
			ChargeRequestID: "req-" + status, ChargeSkipped: true,
		}
		if err := db.Create(job).Error; err != nil {
			t.Fatalf("建任务失败: %v", err)
		}
		if err := svc.finish(job, model.JobStatusCancelled, "已取消", nil); err != nil {
			t.Fatalf("status=%s 结算返回错误: %v", status, err)
		}
		var got model.GenerationJob
		if err := db.Where("id = ?", job.ID).First(&got).Error; err != nil {
			t.Fatalf("读任务失败: %v", err)
		}
		if got.Status != model.JobStatusCancelled {
			t.Fatalf("status=%s 应能结算为 cancelled，实际 %s", status, got.Status)
		}
	}
}

// 结算时间必须写入，便于排查「任务卡住」时确认是否真的走到终态结算。
func TestFinishStampsFinishedAt(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, true)
	before := time.Now().Add(-time.Second)
	if err := svc.finish(job, model.JobStatusFailed, "上游报错", nil, model.JobStatusRunning); err != nil {
		t.Fatalf("结算返回错误: %v", err)
	}
	var got model.GenerationJob
	if err := db.Where("id = ?", job.ID).First(&got).Error; err != nil {
		t.Fatalf("读任务失败: %v", err)
	}
	if got.FinishedAt == nil || got.FinishedAt.Before(before) {
		t.Fatalf("finished_at 应写入结算时刻，实际 %v", got.FinishedAt)
	}
}
