package service

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// 文件任务产物转存的端到端回归。
//
// 缺陷背景：collectResult 先跑「按下标取地址」的通用循环，文件任务随后再跑
// 按角色转存（primary_url / zip_url），同一份主文件和 ZIP 被下载保存两遍。
// 第二批覆盖 items 后第一批的存储键丢失，于是：
//   - 正常成功：留下 4 条文件记录，任务只登记 2 份；
//   - 取消/超时退款：只清理第二批，第一批仍留在用户素材库；
//   - 上游地址只能用一次时，第二次转存会把本已成功取得的主文件判为失败。
//
// 修复是让文件任务在通用循环之前直接分流到 collectFileArtifacts，每个产物
// 只下载、保存一次。以下用例跑真实 runJob → execute → collectResult 链路。

// adaptRawSQLForSQLite 只在测试里把 PG 专有 SQL 改成 SQLite 可执行的形式。
//
// 产品 SQL 保持不动（不要为了测试放宽存储层）：这里通过 GORM 的 Raw 回调
// 把 NOW() 换成 CURRENT_TIMESTAMP、去掉 ?::jsonb 的 jsonb 造型。
func adaptRawSQLForSQLite(t *testing.T, db *gorm.DB) {
	t.Helper()
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("取底层连接失败: %v", err)
	}
	// 内存库共用一条连接，避免保存事务与结算更新互相等锁。
	sqlDB.SetMaxOpenConns(1)
	err = db.Callback().Raw().Before("gorm:raw").Register("test_sqlite_dialect", func(tx *gorm.DB) {
		sql := tx.Statement.SQL.String()
		sql = strings.ReplaceAll(sql, "NOW()", "CURRENT_TIMESTAMP")
		sql = strings.ReplaceAll(sql, "?::jsonb", "?")
		tx.Statement.SQL.Reset()
		tx.Statement.SQL.WriteString(sql)
	})
	if err != nil {
		t.Fatalf("注册测试方言回调失败: %v", err)
	}
}

// fileJobFixture 起一个本地上游，返回文件任务的主文件与 ZIP 地址。
type fileJobFixture struct {
	server   *httptest.Server
	primary  atomic.Int64
	zip      atomic.Int64
	zipStart chan struct{}
	// blockZip 为真时让 ZIP 下载一直挂住，供取消/超时用例命中所需窗口；
	// 成功用例要正常拿到 ZIP，不能阻塞。
	blockZip bool
}

func newFileJobFixture(t *testing.T, blockZip bool) *fileJobFixture {
	t.Helper()
	f := &fileJobFixture{zipStart: make(chan struct{}), blockZip: blockZip}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/create":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				// 公开字面地址能通过下载地址校验；实际连接由 DialContext 全部
				// 转到本地 fixture，不会产生外部网络请求。
				"primary_url": "http://8.8.8.8/main.svg",
				"zip_url":     "http://8.8.8.8/bundle.zip",
			})
		case "/main.svg":
			f.primary.Add(1)
			w.Header().Set("Content-Type", "image/svg+xml")
			_, _ = w.Write([]byte(
				`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>`))
		case "/bundle.zip":
			n := f.zip.Add(1)
			if n == 1 && f.blockZip {
				close(f.zipStart)
				// 模拟「ZIP 下载很慢」：一直等到调用方取消或超时。
				<-r.Context().Done()
				return
			}
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write([]byte("PK\x03\x04zip-artifact"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(f.server.Close)
	return f
}

// wireFileJob 把服务接到本地 fixture，并准备一条文件任务。
func wireFileJob(t *testing.T, mode string) (*GenerationJobService, *model.GenerationJob, *fileJobFixture, context.Context, context.CancelFunc) {
	t.Helper()
	fixture := newFileJobFixture(t, mode != "success")

	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	adaptRawSQLForSQLite(t, db)

	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)

	addr := strings.TrimPrefix(fixture.server.URL, "http://")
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

	// 只有这条合成任务用 admin 角色走本地 fixture，不访问任何真实账号或应用库。
	job.Kind, job.UserRole = model.JobKindFile, "admin"
	job.TargetURL, job.Method = fixture.server.URL+"/create", http.MethodPost
	if err := db.Save(job).Error; err != nil {
		t.Fatalf("保存任务失败: %v", err)
	}

	var ctx context.Context
	var cancel context.CancelFunc
	if mode == "timeout" {
		ctx, cancel = context.WithTimeout(context.Background(), 3*time.Second)
	} else {
		ctx, cancel = context.WithCancel(context.Background())
	}
	t.Cleanup(cancel)
	return svc, job, fixture, ctx, cancel
}

// runFileJob 启动真实执行协程，返回等待结束的函数。
func runFileJob(t *testing.T, svc *GenerationJobService, job *model.GenerationJob, ctx context.Context, cancel context.CancelFunc) <-chan struct{} {
	t.Helper()
	svc.running = 1
	svc.perUser = map[string]int{job.UserID: 1}
	svc.cancels = map[string]context.CancelFunc{job.ID: cancel}
	done := make(chan struct{})
	go func() {
		defer close(done)
		svc.runJob(ctx, cancel, job.ID, job.UserID, GenerationJobSettings{})
	}()
	return done
}

// 正常完成：每个地址只下载一次，只登记两份文件。
func TestFileJobDownloadsEachArtifactOnceOnSuccess(t *testing.T) {
	svc, job, fixture, ctx, cancel := wireFileJob(t, "success")
	done := runFileJob(t, svc, job, ctx, cancel)
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("runJob 未结束")
	}

	status, refunded, settled := jobStatusAndCredit(t, svc.db, job.ID)
	files, resources := countArtifacts(t, svc.db, job.UserID)
	balance := readBalance(t, svc.db, job.UserID)
	resultItems := storedResultItems(t, svc.db, job.ID)
	refunds := refundRows(t, svc.db, job.UserID)

	t.Logf("status=%s primary_downloads=%d zip_downloads=%d files=%d resources=%d refunds=%d balance=%d items=%d",
		status, fixture.primary.Load(), fixture.zip.Load(), files, resources, refunds, balance, resultItems)

	if fixture.primary.Load() != 1 || fixture.zip.Load() != 1 {
		t.Fatalf("每个产物只应下载一次，实际主文件 %d 次、ZIP %d 次", fixture.primary.Load(), fixture.zip.Load())
	}
	if status != model.JobStatusSucceeded || refunded || !settled {
		t.Fatalf("成功任务应为 succeeded、未退款且按成功结算，实际 status=%s refunded=%v settled=%v", status, refunded, settled)
	}
	// 主文件是 image/svg+xml → 登记素材；ZIP 不是媒体 → 只占文件表。
	if files != 2 || resources != 1 {
		t.Fatalf("成功任务应只保存 2 个文件、1 条素材，实际 files=%d resources=%d", files, resources)
	}
	if resultItems != 2 {
		t.Fatalf("任务应登记 2 个结果项，实际 %d", resultItems)
	}
	if refunds != 0 {
		t.Fatalf("成功任务不应产生退款流水，实际 %d 条", refunds)
	}
	if balance != 800 {
		t.Fatalf("成功任务不应改变余额，应为 800，实际 %d", balance)
	}
}

// ZIP 下载期间取消：主动停止不退点（余额保持、流水标记已结算），文件和素材全部清零。
func TestFileJobCancelDuringDownloadLeavesNoArtifacts(t *testing.T) {
	svc, job, fixture, ctx, cancel := wireFileJob(t, "cancel")
	done := runFileJob(t, svc, job, ctx, cancel)

	select {
	case <-fixture.zipStart:
	case <-time.After(10 * time.Second):
		t.Fatal("未进入 ZIP 下载")
	}
	if _, err := svc.Cancel(job.UserID, job.ID); err != nil {
		t.Fatalf("取消失败: %v", err)
	}
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("runJob 未结束")
	}

	status, refunded, settled := jobStatusAndCredit(t, svc.db, job.ID)
	files, resources := countArtifacts(t, svc.db, job.UserID)
	balance := readBalance(t, svc.db, job.UserID)
	refunds := refundRows(t, svc.db, job.UserID)
	if status != model.JobStatusCancelled || refunded || !settled || refunds != 0 || balance != 800 || files != 0 || resources != 0 {
		t.Fatalf("主动取消应保留消费且清理产物，实际 status=%s refunded=%v settled=%v refunds=%d balance=%d files=%d resources=%d",
			status, refunded, settled, refunds, balance, files, resources)
	}
}

// ZIP 下载期间执行超时：退款恰好一次，文件和素材全部清零。
func TestFileJobTimeoutDuringDownloadLeavesNoArtifacts(t *testing.T) {
	svc, job, fixture, ctx, cancel := wireFileJob(t, "timeout")
	done := runFileJob(t, svc, job, ctx, cancel)

	select {
	case <-fixture.zipStart:
	case <-time.After(10 * time.Second):
		t.Fatal("未进入 ZIP 下载")
	}
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("runJob 未结束")
	}

	assertRefundedWithoutArtifacts(t, svc.db, job, "failed", fixture)
}

// assertRefundedWithoutArtifacts 断言「退款恰好一次 + 产物清零 + 终态正确」。
func assertRefundedWithoutArtifacts(t *testing.T, db *gorm.DB, job *model.GenerationJob, wantStatus string, fixture *fileJobFixture) {
	t.Helper()
	status, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	files, resources := countArtifacts(t, db, job.UserID)
	balance := readBalance(t, db, job.UserID)
	refunds := refundRows(t, db, job.UserID)

	t.Logf("status=%s primary_downloads=%d zip_downloads=%d files=%d resources=%d refunds=%d balance=%d",
		status, fixture.primary.Load(), fixture.zip.Load(), files, resources, refunds, balance)

	if status != wantStatus {
		t.Fatalf("终态应为 %s，实际 %s", wantStatus, status)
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
	// 这条是复核缺陷的核心断言：第一批产物不能因为键被覆盖而留下。
	if files != 0 || resources != 0 {
		t.Fatalf("退款后不得留下产物，实际 files=%d resources=%d", files, resources)
	}
}

// storedResultItems 读任务登记的产物条数。
func storedResultItems(t *testing.T, db *gorm.DB, jobID string) int {
	t.Helper()
	var job model.GenerationJob
	if err := db.First(&job, "id = ?", jobID).Error; err != nil {
		t.Fatalf("读任务失败: %v", err)
	}
	var items []GenerationJobItem
	if len(job.ResultStorageKeys) == 0 {
		return 0
	}
	if err := json.Unmarshal(job.ResultStorageKeys, &items); err != nil {
		// 兼容只存字符串数组的写法。
		var keys []string
		if err2 := json.Unmarshal(job.ResultStorageKeys, &keys); err2 != nil {
			t.Fatalf("解析结果项失败: %v", err)
		}
		return len(keys)
	}
	return len(items)
}

// refundRows 统计退款流水条数。
func refundRows(t *testing.T, db *gorm.DB, userID string) int64 {
	t.Helper()
	var n int64
	if err := db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND type = ?", userID, model.CreditTypeRefund).
		Count(&n).Error; err != nil {
		t.Fatalf("统计退款失败: %v", err)
	}
	return n
}
