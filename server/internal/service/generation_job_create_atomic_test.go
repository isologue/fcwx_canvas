package service

import (
	"errors"
	"sync/atomic"
	"testing"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

// 扣点与任务入队必须原子提交。
//
// 缺陷背景：Create 先在独立事务里扣点，再单独插入 generation_jobs。进程若在两步之间退出，
// 重启后没有任务可恢复，用户却已经少了点数，这笔消费也没有关联任务供补偿；
// 插入失败时的补退点是另一次独立写，退款本身失败就只剩日志。

// seedBillingChain 建一条能真正计费的链路：渠道 → 密钥 → 渠道模型 → 用户模型 → 候选。
func seedBillingChain(t *testing.T, db *gorm.DB) {
	t.Helper()
	must := func(err error, what string) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	}
	must(db.AutoMigrate(
		&model.Channel{}, &model.ChannelCredential{}, &model.ChannelModel{},
		&model.UserModelGroup{}, &model.UserModel{}, &model.UserModelCandidate{},
	), "建计费表")
	rows := []any{
		&model.Channel{ID: "ch-atomic", Name: "本地渠道", BaseURL: "http://127.0.0.1", Enabled: true},
		&model.ChannelCredential{ID: "cred-atomic", ChannelID: "ch-atomic", Name: "密钥", APIKeyCipher: "x", Enabled: true},
		&model.ChannelModel{ID: "cm-atomic", CredentialID: "cred-atomic", ModelName: "test-model", Capabilities: []string{"image", "video", "audio", "text", "file"}, Enabled: true},
		&model.UserModelGroup{ID: "g-atomic", Name: "分组", Enabled: true},
		&model.UserModel{ID: "um-atomic", GroupID: "g-atomic", Name: "测试模型", Enabled: true, CreditCost: 100, BillingMode: "per_call"},
		&model.UserModelCandidate{ID: "umc-atomic", UserModelID: "um-atomic", ChannelModelID: "cm-atomic"},
	}
	for _, row := range rows {
		must(db.Create(row).Error, "写计费链")
	}
}

// injectGenerationJobCreateError 让 generation_jobs 的 INSERT 失败（模拟入队写库出错）。
func injectGenerationJobCreateError(t *testing.T, db *gorm.DB, failFirst int) func() {
	t.Helper()
	const name = "test_generation_job_create_error"
	var seen atomic.Int64
	if err := db.Callback().Create().Before("gorm:create").Register(name, func(tx *gorm.DB) {
		if tx.Statement.Schema == nil || tx.Statement.Schema.Table != "generation_jobs" {
			return
		}
		if int(seen.Add(1)) <= failFirst {
			tx.AddError(errors.New("注入的入队失败"))
		}
	}); err != nil {
		t.Fatalf("注册注入回调失败: %v", err)
	}
	return func() { _ = db.Callback().Create().Remove(name) }
}

func consumeRows(t *testing.T, db *gorm.DB, userID string) int64 {
	t.Helper()
	var count int64
	if err := db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND type = ?", userID, model.CreditTypeConsume).
		Count(&count).Error; err != nil {
		t.Fatalf("统计消费流水失败: %v", err)
	}
	return count
}

func newAtomicCreateService(t *testing.T, db *gorm.DB) *GenerationJobService {
	t.Helper()
	cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
	if err != nil {
		t.Fatalf("建 cipher 失败: %v", err)
	}
	return &GenerationJobService{
		db:       db,
		settings: NewGenerationJobSettingsService(db),
		credits:  NewCreditService(db),
		proxy:    NewProxyService(NewChannelService(db, cipher)),
	}
}

func atomicCreateInput() CreateGenerationJobInput {
	return CreateGenerationJobInput{
		UserID:       "u-atomic",
		UserRole:     "user",
		Kind:         model.JobKindImage,
		Model:        "test-model",
		CredentialID: "cred-atomic",
		UserModelID:  "um-atomic",
		TargetURL:    "https://example.com/generate",
		Method:       "POST",
		ContentType:  "application/json",
		Body:         []byte(`{"prompt":"落在事务里"}`),
	}
}

// 入队失败（写 generation_jobs 报错）：必须整体回滚，不能留下扣点流水和扣款。
func TestCreateRollsBackChargeWhenJobInsertFails(t *testing.T) {
	db := newSettlementDB(t)
	seedBillingChain(t, db)
	if err := db.Create(&model.User{
		ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 500,
	}).Error; err != nil {
		t.Fatalf("建用户失败: %v", err)
	}
	svc := newAtomicCreateService(t, db)

	stop := injectGenerationJobCreateError(t, db, 1)
	_, err := svc.Create(atomicCreateInput())
	stop()
	if err == nil {
		t.Fatal("入队失败应当返回错误")
	}

	var jobs int64
	if err := db.Model(&model.GenerationJob{}).Where("user_id = ?", "u-atomic").Count(&jobs).Error; err != nil {
		t.Fatalf("统计任务失败: %v", err)
	}
	consumes := consumeRows(t, db, "u-atomic")
	balance := readBalance(t, db, "u-atomic")

	t.Logf("err=%v jobs=%d consume_rows=%d balance=%d", err, jobs, consumes, balance)

	if jobs != 0 {
		t.Fatalf("入队失败不应留下任务，实际 %d 条", jobs)
	}
	// 核心断言：扣点必须随事务一起回滚，否则就是「扣了点却没有任务」。
	if consumes != 0 {
		t.Fatalf("入队失败不应留下消费流水，实际 %d 条", consumes)
	}
	if balance != 500 {
		t.Fatalf("入队失败后余额应保持不变（500），实际 %d", balance)
	}
}

// 正常创建：扣点流水与任务在同一次提交里可见，余额按价格扣减。
func TestCreateCommitsChargeAndJobTogether(t *testing.T) {
	db := newSettlementDB(t)
	seedBillingChain(t, db)
	if err := db.Create(&model.User{
		ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 500,
	}).Error; err != nil {
		t.Fatalf("建用户失败: %v", err)
	}
	svc := newAtomicCreateService(t, db)

	view, err := svc.Create(atomicCreateInput())
	if err != nil {
		t.Fatalf("创建任务失败: %v", err)
	}

	var jobs int64
	if err := db.Model(&model.GenerationJob{}).Where("id = ?", view.ID).Count(&jobs).Error; err != nil {
		t.Fatalf("统计任务失败: %v", err)
	}
	consumes := consumeRows(t, db, "u-atomic")
	balance := readBalance(t, db, "u-atomic")

	t.Logf("job=%s jobs=%d consume_rows=%d balance=%d", view.ID, jobs, consumes, balance)

	if jobs != 1 {
		t.Fatalf("应恰好创建 1 个任务，实际 %d", jobs)
	}
	if consumes != 1 {
		t.Fatalf("应恰好 1 条消费流水，实际 %d", consumes)
	}
	if balance != 400 {
		t.Fatalf("按次价格 100，余额应为 400，实际 %d", balance)
	}
}
