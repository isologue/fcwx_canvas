package service

import (
	"context"
	"fmt"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// 这一组用例端到端跑真实的调度 SQL。
//
// 之前「满额用户占满候选窗口」这类问题只能靠读代码判断，因为 dispatchOnce
// 依赖数据库、并发计数和 goroutine。这里用内存 SQLite 把真实的 Where/Order/Limit
// 跑起来，直接断言「谁被认领、谁没被认领」，避免只验证了纯函数却漏掉
// SQL 本身写错（例如 NOT IN 加在了错误的查询层级）。
//
// 用例只验证认领结果（queued → running），不等待 runJob 真正执行：
// runJob 会去请求上游并失败结算，与本用例关注的调度选择无关。

// dispatchSettings 直接注入设置缓存。
//
// 不用 GenerationJobSettingsService.Write：它走 shared_configs 的
// `::jsonb` + `ON CONFLICT` PG 专有语法，内存 SQLite 无法执行。
// 这里只关心调度 SQL 的选择结果，设置来源不影响该断言。
func dispatchSettings(settings GenerationJobSettings) *GenerationJobSettingsService {
	return &GenerationJobSettingsService{cache: &settings}
}

// noopStartJob 代替真实 runJob：本组测试只验证调度认领（queued -> running），
// 不能让执行协程因上游请求快速失败/结算把 running 状态改走。
func noopStartJob(context.Context, context.CancelFunc, string, string, GenerationJobSettings) {}

func dispatchDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := openMemoryDB(t)
	if err := db.AutoMigrate(&model.GenerationJob{}, &model.SharedConfig{}); err != nil {
		t.Fatalf("建表失败: %v", err)
	}
	return db
}

func seedQueuedJob(t *testing.T, db *gorm.DB, id, userID string, ageSeconds int) {
	t.Helper()
	if err := db.Create(&model.GenerationJob{
		ID: id, UserID: userID, UserRole: "user", Kind: model.JobKindImage,
		Model: "m", Status: model.JobStatusQueued, TargetURL: "https://upstream.test/x",
		CreatedAt: time.Now().Add(-time.Duration(ageSeconds) * time.Second),
	}).Error; err != nil {
		t.Fatalf("建排队任务 %s 失败: %v", id, err)
	}
}

func runningIDs(t *testing.T, db *gorm.DB) []string {
	t.Helper()
	var jobs []model.GenerationJob
	if err := db.Where("status = ?", model.JobStatusRunning).Order("id ASC").Find(&jobs).Error; err != nil {
		t.Fatalf("读取已认领任务失败: %v", err)
	}
	ids := make([]string, 0, len(jobs))
	for _, job := range jobs {
		ids = append(ids, job.ID)
	}
	return ids
}

// 核心回归：队首全是某个满额用户的任务时，后面其它用户仍必须被认领。
//
// 修复前是「先取 slots*4 条候选再逐个跳过满额用户」，
// 窗口会被一个用户占满，其它用户即使全站有空闲槽位也永远跑不到。
func TestDispatchSkipsSaturatedUserAtSQLLevel(t *testing.T) {
	db := dispatchDB(t)
	const (
		userBusy = "u-busy"
		userFree = "u-free"
	)
	// 用户 A 已占满单用户并发上限（1 个在跑）。
	if err := db.Create(&model.GenerationJob{
		ID: "a-running", UserID: userBusy, UserRole: "user", Kind: model.JobKindImage,
		Model: "m", Status: model.JobStatusRunning, TargetURL: "https://upstream.test/x",
	}).Error; err != nil {
		t.Fatalf("建在跑任务失败: %v", err)
	}
	// A 还有 6 条更早的排队任务，足以占满整个候选窗口（slots*4）。
	for i := 0; i < 6; i++ {
		seedQueuedJob(t, db, fmt.Sprintf("busy-%d", i), userBusy, 100-i)
	}
	// B 的任务更晚创建，原本会落在窗口之外。
	seedQueuedJob(t, db, "free-0", userFree, 10)

	settingsSvc := dispatchSettings(GenerationJobSettings{
		MaxConcurrent: 2, MaxConcurrentPerUser: 1,
		QueueTimeoutSeconds: 600, RunTimeoutSeconds: 120, PollIntervalSeconds: 1, RetentionDays: 7,
	})

	svc := &GenerationJobService{
		db:       db,
		settings: settingsSvc,
		perUser:  map[string]int{userBusy: 1},
		cancels:  make(map[string]context.CancelFunc),
		running:  1,
		startJob: noopStartJob,
	}
	svc.dispatchOnce()

	ids := runningIDs(t, db)
	if len(ids) != 2 {
		t.Fatalf("应有 2 条 running（1 条原有 + 1 条新认领），实际 %v", ids)
	}
	for _, id := range ids {
		switch id {
		case "a-running", "free-0":
		default:
			t.Fatalf("满额用户的排队任务不应被认领，实际认领了 %s（列表 %v）", id, ids)
		}
	}
	svc.Stop()
}

// 没有满额用户时，按创建时间先后认领（先来先服务）。
func TestDispatchClaimsInCreatedOrder(t *testing.T) {
	db := dispatchDB(t)
	seedQueuedJob(t, db, "old-1", "u1", 100)
	seedQueuedJob(t, db, "old-2", "u2", 50)
	seedQueuedJob(t, db, "new-3", "u3", 1)

	settingsSvc := dispatchSettings(GenerationJobSettings{
		MaxConcurrent: 2, MaxConcurrentPerUser: 1,
		QueueTimeoutSeconds: 600, RunTimeoutSeconds: 120, PollIntervalSeconds: 1, RetentionDays: 7,
	})
	svc := &GenerationJobService{
		db: db, settings: settingsSvc,
		perUser: map[string]int{}, cancels: make(map[string]context.CancelFunc),
		startJob: noopStartJob,
	}
	svc.dispatchOnce()
	defer svc.Stop()

	ids := runningIDs(t, db)
	if len(ids) != 2 {
		t.Fatalf("应有 2 条被认领，实际 %v", ids)
	}
	for _, id := range ids {
		if id == "new-3" {
			t.Fatalf("应先认领更早的任务，实际 %v", ids)
		}
	}
}

// 全站槽位已满时不认领任何任务。
func TestDispatchDoesNothingWhenFull(t *testing.T) {
	db := dispatchDB(t)
	seedQueuedJob(t, db, "pending-1", "u1", 10)

	settingsSvc := dispatchSettings(GenerationJobSettings{
		MaxConcurrent: 1, MaxConcurrentPerUser: 1,
		QueueTimeoutSeconds: 600, RunTimeoutSeconds: 120, PollIntervalSeconds: 1, RetentionDays: 7,
	})
	svc := &GenerationJobService{
		db: db, settings: settingsSvc,
		perUser: map[string]int{}, cancels: make(map[string]context.CancelFunc),
		running:  1,
		startJob: noopStartJob,
	}
	svc.dispatchOnce()
	defer svc.Stop()

	if ids := runningIDs(t, db); len(ids) != 0 {
		t.Fatalf("槽位已满时不应认领任何任务，实际 %v", ids)
	}
}
