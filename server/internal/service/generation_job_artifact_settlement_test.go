package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/isologue/fcwx/server/internal/model"
)

// 普通多产物任务中任一必需产物本地转存失败，都不能按成功结算；
// 已经保存的部分必须先清理，再由失败结算退款。
func TestPartialArtifactStoreFailureRefundsAndCleansSavedArtifacts(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	adaptRawSQLForSQLite(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)

	pngBytes, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
	if err != nil {
		t.Fatalf("解码测试图片失败: %v", err)
	}
	pngURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes)
	badURL := "data:image/png;base64,@@@not-valid-base64@@@"
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/create":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{
					{"url": pngURL},
					{"url": badURL},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(fixture.Close)

	addr := strings.TrimPrefix(fixture.URL, "http://")
	downloader := NewRemoteDownloadService()
	downloader.client.Transport = &http.Transport{
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, addr)
		},
	}
	t.Cleanup(downloader.client.CloseIdleConnections)
	storage := NewStorageService(db, NewWebdavService(db))
	svc.storage = storage
	svc.imports = NewImportService(db, storage, downloader, nil)
	svc.proxy = NewProxyService(nil)
	job.Kind, job.UserRole = model.JobKindImage, "admin"
	job.TargetURL, job.Method = fixture.URL+"/create", http.MethodPost
	if err := db.Save(job).Error; err != nil {
		t.Fatalf("保存任务失败: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	t.Cleanup(cancel)
	done := runFileJob(t, svc, job, ctx, cancel)
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("runJob 未结束")
	}

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)
	if status != model.JobStatusFailed || !refunded || settled || refunds != 1 || balance != 900 || files != 0 || resources != 0 {
		t.Fatalf("部分转存失败应整体失败退款并清理已保存部分，实际 status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d",
			status, refunded, settled, refunds, balance, files, resources)
	}
}

// 失败结算事务持续不生效时，不能提前删产物：任务保持 running、未退款、产物仍在，等待恢复补偿。
func TestFailureSettlementAfterSaveKeepsArtifactsWhenRefundCannotCommit(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))
	item := seedSavedItem(t, db, job.UserID, "image:settlement-fail-keep")
	injectCreditTransactionUpdateError(t, db, 0, true)

	svc.settleArtifactsByFinalStatus(job, &jobResult{Items: []GenerationJobItem{item}})

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)
	if status != model.JobStatusRunning || refunded || settled || refunds != 0 || balance != 800 || files != 1 || resources != 1 {
		t.Fatalf("结算失败时不得删产物或伪造终态，实际 status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d",
			status, refunded, settled, refunds, balance, files, resources)
	}
}

// 失败结算首次事务失败后由补偿重试成功：确认落 failed 且退款一次后，才清理产物。
func TestFailureSettlementAfterSaveCleansArtifactsOnlyAfterRefundCommits(t *testing.T) {
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.storage = NewStorageService(db, NewWebdavService(db))
	item := seedSavedItem(t, db, job.UserID, "image:settlement-fail-retry")
	injectCreditTransactionUpdateError(t, db, 1, false)

	svc.settleArtifactsByFinalStatus(job, &jobResult{Items: []GenerationJobItem{item}})

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)
	if status != model.JobStatusFailed || !refunded || settled || refunds != 1 || balance != 900 || files != 0 || resources != 0 {
		t.Fatalf("补偿退款成功后才应清理产物，实际 status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d",
			status, refunded, settled, refunds, balance, files, resources)
	}
}

// 排队中主动停止：消费保留、流水标记已结算、不产生退款，后续恢复也不能再退。
func TestCancelQueuedKeepsChargeAndMarksSettled(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusQueued, false)
	view, err := svc.Cancel(job.UserID, job.ID)
	if err != nil {
		t.Fatalf("取消失败: %v", err)
	}
	if view.Status != model.JobStatusCancelled || !strings.Contains(view.ErrorMessage, "不予退回") {
		t.Fatalf("应落 cancelled 且提示不退款，实际 status=%s msg=%q", view.Status, view.ErrorMessage)
	}
	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)
	if status != model.JobStatusCancelled || refunded || !settled || balance != 800 || refunds != 0 {
		t.Fatalf("排队取消应保留消费且不退款，实际 status=%s refunded=%v settled=%v balance=%d refunds=%d",
			status, refunded, settled, balance, refunds)
	}
}

// 取消结算事务失败：任务保持 running 且取消意图持久化，不回退到失败退款；恢复时补做 cancelled 结算。
func TestCancelSettlementFailureKeepsIntentAndRecoveryFinalizesCancelled(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	_, cancel := context.WithCancel(context.Background())
	svc.cancels = map[string]context.CancelFunc{job.ID: cancel}
	injectCreditTransactionUpdateError(t, db, 1, false)

	if _, err := svc.Cancel(job.UserID, job.ID); err == nil {
		t.Fatal("首次取消结算应因注入的写入错误失败")
	}
	var cancelRequested bool
	if err := db.Model(&model.GenerationJob{}).Select("cancel_requested").Where("id = ?", job.ID).Scan(&cancelRequested).Error; err != nil {
		t.Fatalf("读取取消意图失败: %v", err)
	}
	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)
	if status != model.JobStatusRunning || !cancelRequested || refunded || settled || balance != 800 || refunds != 0 {
		t.Fatalf("取消结算失败应保持 running + cancel_requested 且不退款，实际 status=%s cancel=%v refunded=%v settled=%v balance=%d refunds=%d",
			status, cancelRequested, refunded, settled, balance, refunds)
	}

	svc.recoverInterrupted()

	status, refunded, settled = jobStatusAndCredit(t, db, job.ID)
	balance = readBalance(t, db, job.UserID)
	refunds = refundRows(t, db, job.UserID)
	if status != model.JobStatusCancelled || refunded || !settled || balance != 800 || refunds != 0 {
		t.Fatalf("恢复应补做 cancelled 结算且不退款，实际 status=%s refunded=%v settled=%v balance=%d refunds=%d",
			status, refunded, settled, balance, refunds)
	}
}

// runJob panic 收尾：已持久化取消意图时必须落 cancelled 且不退款，不能无条件改成 failed 退款。
func TestPanicSettlementHonorsCancelRequested(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	if err := db.Model(&model.GenerationJob{}).Where("id = ?", job.ID).Update("cancel_requested", true).Error; err != nil {
		t.Fatalf("设置取消意图失败: %v", err)
	}
	svc.settlePanickedJob(job.ID, "injected panic")

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)
	if status != model.JobStatusCancelled || refunded || !settled || balance != 800 || refunds != 0 {
		t.Fatalf("panic 且存在取消意图时应落 cancelled 不退点，实际 status=%s refunded=%v settled=%v balance=%d refunds=%d",
			status, refunded, settled, balance, refunds)
	}
}

// 没有取消意图的 panic 仍按执行异常失败退款。
func TestPanicWithoutCancelIntentRefundsAsFailed(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)
	svc.settlePanickedJob(job.ID, "injected panic")

	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)
	if status != model.JobStatusFailed || !refunded || settled || balance != 900 || refunds != 1 {
		t.Fatalf("普通 panic 应失败退款一次，实际 status=%s refunded=%v settled=%v balance=%d refunds=%d",
			status, refunded, settled, balance, refunds)
	}
}
