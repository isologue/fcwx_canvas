package service

import (
	"bytes"
	"errors"
	"mime/multipart"
	"net/http"
	"strconv"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

func newIdempotentCreateService(t *testing.T) (*GenerationJobService, *gorm.DB) {
	t.Helper()
	db := newSettlementDB(t)
	if err := db.AutoMigrate(&model.GenerationJobIdempotency{}, &model.GenerationJobIdempotencyWatermark{}); err != nil {
		t.Fatalf("建幂等表失败: %v", err)
	}
	seedBillingChain(t, db)
	if err := db.Create(&model.User{
		ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 500,
	}).Error; err != nil {
		t.Fatalf("建用户失败: %v", err)
	}
	return newAtomicCreateService(t, db), db
}

func testSubmitID(age time.Duration) string {
	now := time.Now().Add(-age).UnixMilli()
	return strconv.FormatInt(now, 36) + "-idem-" + strconv.FormatInt(time.Now().UnixNano(), 36)
}

func idempotentInput(submitID string) CreateGenerationJobInput {
	input := atomicCreateInput()
	input.SubmitID = submitID
	return input
}

func multipartIdempotentInput(t *testing.T, boundary, submitID, fileContent string) CreateGenerationJobInput {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	if err := writer.SetBoundary(boundary); err != nil {
		t.Fatalf("设置 multipart boundary 失败: %v", err)
	}
	if err := writer.WriteField("model", "test-model"); err != nil {
		t.Fatalf("写 multipart model 失败: %v", err)
	}
	if err := writer.WriteField("prompt", "a cat"); err != nil {
		t.Fatalf("写 multipart prompt 失败: %v", err)
	}
	part, err := writer.CreateFormFile("image", "reference.png")
	if err != nil {
		t.Fatalf("创建 multipart 文件字段失败: %v", err)
	}
	if _, err := part.Write([]byte(fileContent)); err != nil {
		t.Fatalf("写 multipart 文件失败: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("关闭 multipart writer 失败: %v", err)
	}
	input := idempotentInput(submitID)
	input.Body = buf.Bytes()
	input.ContentType = writer.FormDataContentType()
	input.Header = http.Header{"Content-Type": []string{input.ContentType}}
	return input
}

func countJobs(t *testing.T, db *gorm.DB, userID string) int64 {
	t.Helper()
	var count int64
	if err := db.Model(&model.GenerationJob{}).Where("user_id = ?", userID).Count(&count).Error; err != nil {
		t.Fatalf("统计任务失败: %v", err)
	}
	return count
}

func TestCreateIdempotentReplayReturnsSameJobWithoutExtraCharge(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	submitID := testSubmitID(0)
	input := idempotentInput(submitID)

	first, err := svc.Create(input)
	if err != nil {
		t.Fatalf("第一次创建失败: %v", err)
	}
	second, err := svc.Create(input)
	if err != nil {
		t.Fatalf("同键重放应返回原任务，实际错误: %v", err)
	}
	if first.ID != second.ID {
		t.Fatalf("同键重放应返回同一个任务：%s != %s", first.ID, second.ID)
	}
	if second.SubmitID != submitID {
		t.Fatalf("任务视图应带 submitId=%q，实际 %q", submitID, second.SubmitID)
	}
	if got := countJobs(t, db, "u-atomic"); got != 1 {
		t.Fatalf("同键重放不应创建第二个任务，实际 %d", got)
	}
	if got := consumeRows(t, db, "u-atomic"); got != 1 {
		t.Fatalf("同键重放不应重复扣点，消费流水 %d 条", got)
	}
	if got := readBalance(t, db, "u-atomic"); got != 400 {
		t.Fatalf("同键重放后余额应仍为 400，实际 %d", got)
	}
	var records int64
	if err := db.Model(&model.GenerationJobIdempotency{}).Count(&records).Error; err != nil {
		t.Fatalf("统计幂等记录失败: %v", err)
	}
	if records != 1 {
		t.Fatalf("幂等记录应只有 1 条，实际 %d", records)
	}

	found, err := svc.GetBySubmitID("u-atomic", submitID)
	if err != nil || found.ID != first.ID {
		t.Fatalf("按 submitId 应查到原任务，实际 id=%v err=%v", found, err)
	}
	if _, err := svc.GetBySubmitID("u-other", submitID); !errors.Is(err, ErrIdempotencyNotFound) {
		t.Fatalf("其他用户不能查到该提交，实际 %v", err)
	}
}

func TestCreateIdempotentConflictOnDifferentRequest(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	submitID := testSubmitID(0)
	input := idempotentInput(submitID)
	first, err := svc.Create(input)
	if err != nil {
		t.Fatalf("第一次创建失败: %v", err)
	}
	changed := input
	changed.Body = []byte(`{"prompt":"换了提示词"}`)
	if _, err := svc.Create(changed); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("同键不同请求应返回 ErrIdempotencyConflict，实际 %v", err)
	}
	if got := countJobs(t, db, "u-atomic"); got != 1 {
		t.Fatalf("冲突不应创建新任务，实际 %d", got)
	}
	if got := consumeRows(t, db, "u-atomic"); got != 1 {
		t.Fatalf("冲突不应重复扣点，消费流水 %d 条", got)
	}
	if got := readBalance(t, db, "u-atomic"); got != 400 {
		t.Fatalf("冲突后余额应仍为 400，实际 %d", got)
	}
	if found, err := svc.GetBySubmitID("u-atomic", submitID); err != nil || found.ID != first.ID {
		t.Fatalf("冲突后按 submitId 仍应返回原任务，实际 %v err=%v", found, err)
	}
}

func TestCreateIdempotentExpiredSubmitIDRejected(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	old := testSubmitID(8 * 24 * time.Hour)
	if _, err := svc.Create(idempotentInput(old)); !errors.Is(err, ErrIdempotencyExpired) {
		t.Fatalf("超过保留期的 submitId 应返回 ErrIdempotencyExpired，实际 %v", err)
	}
	if got := countJobs(t, db, "u-atomic"); got != 0 {
		t.Fatalf("过期 submitId 不应创建任务，实际 %d", got)
	}
	if got := consumeRows(t, db, "u-atomic"); got != 0 {
		t.Fatalf("过期 submitId 不应扣点，消费流水 %d 条", got)
	}
	if got := readBalance(t, db, "u-atomic"); got != 500 {
		t.Fatalf("过期 submitId 后余额应不变，实际 %d", got)
	}
	if _, err := svc.GetBySubmitID("u-atomic", old); !errors.Is(err, ErrIdempotencyExpired) {
		t.Fatalf("按过期 submitId 查询应返回 ErrIdempotencyExpired，实际 %v", err)
	}
}

func TestCreateIdempotentTaskCleanupStillRejectsReplay(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	submitID := testSubmitID(0)
	input := idempotentInput(submitID)
	first, err := svc.Create(input)
	if err != nil {
		t.Fatalf("第一次创建失败: %v", err)
	}
	if err := db.Where("id = ?", first.ID).Delete(&model.GenerationJob{}).Error; err != nil {
		t.Fatalf("删除任务失败: %v", err)
	}
	if _, err := svc.Create(input); !errors.Is(err, ErrIdempotencyExpired) {
		t.Fatalf("任务清理后旧键重放应返回 ErrIdempotencyExpired，实际 %v", err)
	}
	if got := countJobs(t, db, "u-atomic"); got != 0 {
		t.Fatalf("任务清理后旧键重放不应重新建任务，实际 %d", got)
	}
	if got := consumeRows(t, db, "u-atomic"); got != 1 {
		t.Fatalf("任务清理后旧键重放不应再扣点，消费流水 %d 条", got)
	}
	if _, err := svc.GetBySubmitID("u-atomic", submitID); !errors.Is(err, ErrIdempotencyExpired) {
		t.Fatalf("任务清理后按 submitId 查询应返回 ErrIdempotencyExpired，实际 %v", err)
	}
}

func TestCreateIdempotentRollsBackRecordWhenJobInsertFails(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	submitID := testSubmitID(0)
	input := idempotentInput(submitID)
	stop := injectGenerationJobCreateError(t, db, 1)
	_, err := svc.Create(input)
	stop()
	if err == nil {
		t.Fatal("入队失败应返回错误")
	}
	var records int64
	if err := db.Model(&model.GenerationJobIdempotency{}).Count(&records).Error; err != nil {
		t.Fatalf("统计幂等记录失败: %v", err)
	}
	if records != 0 {
		t.Fatalf("任务入队失败时幂等记录必须一起回滚，实际 %d 条", records)
	}
	if got := countJobs(t, db, "u-atomic"); got != 0 {
		t.Fatalf("入队失败不应留下任务，实际 %d", got)
	}
	if got := consumeRows(t, db, "u-atomic"); got != 0 {
		t.Fatalf("入队失败不应留下消费流水，实际 %d", got)
	}
	if got := readBalance(t, db, "u-atomic"); got != 500 {
		t.Fatalf("入队失败后余额应不变，实际 %d", got)
	}
	// 回滚后的同键请求应能正常创建（幂等记录没有残留占位）。
	if _, err := svc.Create(input); err != nil {
		t.Fatalf("回滚后同键重试应成功，实际 %v", err)
	}
	if got := countJobs(t, db, "u-atomic"); got != 1 {
		t.Fatalf("回滚后重试应创建 1 个任务，实际 %d", got)
	}
}

func TestCreateIdempotentConcurrentSameRequest(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	submitID := testSubmitID(0)
	input := idempotentInput(submitID)
	type result struct {
		view *GenerationJobView
		err  error
	}
	const workers = 2
	start := make(chan struct{})
	results := make(chan result, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			view, err := svc.Create(input)
			results <- result{view: view, err: err}
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	var jobID string
	success := 0
	for item := range results {
		if item.err != nil {
			t.Fatalf("并发同键请求不应失败: %v", item.err)
		}
		if jobID == "" {
			jobID = item.view.ID
		}
		if item.view.ID != jobID {
			t.Fatalf("并发同键请求应返回同一任务：%s != %s", item.view.ID, jobID)
		}
		success++
	}
	if success != workers {
		t.Fatalf("并发请求应全部成功返回，实际 %d", success)
	}
	if got := countJobs(t, db, "u-atomic"); got != 1 {
		t.Fatalf("并发同键只应创建 1 个任务，实际 %d", got)
	}
	if got := consumeRows(t, db, "u-atomic"); got != 1 {
		t.Fatalf("并发同键只应扣 1 次点，消费流水 %d 条", got)
	}
	if got := readBalance(t, db, "u-atomic"); got != 400 {
		t.Fatalf("并发同键后余额应为 400，实际 %d", got)
	}
}

func TestCleanupExpiredIdempotencyKeepsTasksAndRemovesExpiredRecords(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	submitID := testSubmitID(0)
	if _, err := svc.Create(idempotentInput(submitID)); err != nil {
		t.Fatalf("创建任务失败: %v", err)
	}
	if err := svc.cleanupExpiredIdempotency(time.Now().Add(8 * 24 * time.Hour)); err != nil {
		t.Fatalf("清理过期幂等记录失败: %v", err)
	}
	var records int64
	if err := db.Model(&model.GenerationJobIdempotency{}).Count(&records).Error; err != nil {
		t.Fatalf("统计幂等记录失败: %v", err)
	}
	if records != 0 {
		t.Fatalf("过期幂等记录应被清理，实际 %d 条", records)
	}
	if got := countJobs(t, db, "u-atomic"); got != 1 {
		t.Fatalf("清理幂等记录不应删除任务，实际 %d", got)
	}
}

func TestCleanupWatermarkPreventsResurrectingOldKeysWhenRetentionGrows(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	// 6 天前签发的键当前仍在 7 天保留期内；把清理时间推进 2 天后它会被清理。
	submitID := testSubmitID(6 * 24 * time.Hour)
	input := idempotentInput(submitID)
	if _, err := svc.Create(input); err != nil {
		t.Fatalf("创建任务失败: %v", err)
	}
	if err := svc.cleanupExpiredIdempotency(time.Now().Add(2 * 24 * time.Hour)); err != nil {
		t.Fatalf("清理过期幂等记录失败: %v", err)
	}
	var watermark model.GenerationJobIdempotencyWatermark
	if err := db.First(&watermark, 1).Error; err != nil {
		t.Fatalf("读取清理水位失败: %v", err)
	}
	if watermark.MaxCleanedIssuedAt.IsZero() {
		t.Fatal("清理后应写入签发时间水位")
	}
	// 模拟管理员把保留期调大：签发时间仍在新的保留期内，但该键已经被清理过，不能当新提交。
	settings := svc.settings.Read()
	settings.RetentionDays = 30
	svc.settings.cache = &settings
	if _, err := svc.Create(input); !errors.Is(err, ErrIdempotencyExpired) {
		t.Fatalf("调大保留期后已清理旧键应仍返回 ErrIdempotencyExpired，实际 %v", err)
	}
	if _, err := svc.GetBySubmitID("u-atomic", submitID); !errors.Is(err, ErrIdempotencyExpired) {
		t.Fatalf("调大保留期后按已清理旧键查询应返回 ErrIdempotencyExpired，实际 %v", err)
	}
	if got := countJobs(t, db, "u-atomic"); got != 1 {
		t.Fatalf("已清理旧键重放不应新建任务，实际 %d", got)
	}
	if got := consumeRows(t, db, "u-atomic"); got != 1 {
		t.Fatalf("已清理旧键重放不应再次扣点，消费流水 %d 条", got)
	}
}

func TestCreateIdempotentMultipartBoundaryDoesNotChangeFingerprint(t *testing.T) {
	svc, db := newIdempotentCreateService(t)
	submitID := testSubmitID(0)
	first := multipartIdempotentInput(t, "first-boundary-001", submitID, "same-image-bytes")
	second := multipartIdempotentInput(t, "second-boundary-002", submitID, "same-image-bytes")
	if bytes.Equal(first.Body, second.Body) {
		t.Fatal("测试夹具应生成 boundary 不同的两个 multipart body")
	}
	if first.ContentType == second.ContentType {
		t.Fatal("测试夹具应生成不同 Content-Type")
	}
	firstView, err := svc.Create(first)
	if err != nil {
		t.Fatalf("首次 multipart 创建失败: %v", err)
	}
	secondView, err := svc.Create(second)
	if err != nil {
		t.Fatalf("同内容不同 boundary 的重试应返回原任务，实际错误: %v", err)
	}
	if firstView.ID != secondView.ID {
		t.Fatalf("同内容不同 boundary 应返回同一个任务：%s != %s", firstView.ID, secondView.ID)
	}
	if got := countJobs(t, db, "u-atomic"); got != 1 {
		t.Fatalf("multipart 重试不应创建第二个任务，实际 %d", got)
	}
	if got := consumeRows(t, db, "u-atomic"); got != 1 {
		t.Fatalf("multipart 重试不应重复扣点，消费流水 %d 条", got)
	}
	changed := multipartIdempotentInput(t, "third-boundary-003", submitID, "different-image-bytes")
	if _, err := svc.Create(changed); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("同键但文件内容变化应返回 ErrIdempotencyConflict，实际 %v", err)
	}
	if got := countJobs(t, db, "u-atomic"); got != 1 {
		t.Fatalf("文件内容冲突不应创建新任务，实际 %d", got)
	}
}

func TestGenerationBodyFingerprintPreservesMultipartOrder(t *testing.T) {
	build := func(boundary, first, second string) ([]byte, string) {
		var buf bytes.Buffer
		writer := multipart.NewWriter(&buf)
		if err := writer.SetBoundary(boundary); err != nil {
			t.Fatalf("设置 boundary 失败: %v", err)
		}
		if err := writer.WriteField("prompt", first); err != nil {
			t.Fatalf("写第一个同名字段失败: %v", err)
		}
		if err := writer.WriteField("prompt", second); err != nil {
			t.Fatalf("写第二个同名字段失败: %v", err)
		}
		if err := writer.Close(); err != nil {
			t.Fatalf("关闭 multipart 失败: %v", err)
		}
		return buf.Bytes(), writer.FormDataContentType()
	}
	first, firstType := build("order-boundary-a", "one", "two")
	sameOrder, sameOrderType := build("order-boundary-b", "one", "two")
	reversed, reversedType := build("order-boundary-c", "two", "one")
	firstDigest, firstNormalized := generationBodyFingerprint(first, firstType)
	sameOrderDigest, sameOrderNormalized := generationBodyFingerprint(sameOrder, sameOrderType)
	reversedDigest, reversedNormalized := generationBodyFingerprint(reversed, reversedType)
	if firstNormalized != sameOrderNormalized || firstNormalized != reversedNormalized {
		t.Fatalf("不同 boundary 应归一到同一个 media type：%q / %q / %q", firstNormalized, sameOrderNormalized, reversedNormalized)
	}
	if firstDigest != sameOrderDigest {
		t.Fatal("同顺序、同内容、不同 boundary 的 multipart 指纹应一致")
	}
	if firstDigest == reversedDigest {
		t.Fatal("同名 multipart 字段换序后指纹必须变化，不能把上游会收到不同顺序的请求当同一个请求")
	}
}

func TestValidateSubmitIDRejectsMalformedAndOldKeys(t *testing.T) {
	now := time.Now()
	if err := validateSubmitID("not-a-timestamp", now, 7); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("畸形 submitId 应返回 ErrJobInvalid，实际 %v", err)
	}
	if err := validateSubmitID("", now, 7); err != nil {
		t.Fatalf("空 submitId 是旧客户端兼容路径，应通过校验，实际 %v", err)
	}
	if err := validateSubmitID(testSubmitID(8*24*time.Hour), now, 7); !errors.Is(err, ErrIdempotencyExpired) {
		t.Fatalf("超龄 submitId 应返回 ErrIdempotencyExpired，实际 %v", err)
	}
	if err := validateSubmitID(testSubmitID(time.Minute), now, 7); err != nil {
		t.Fatalf("保留期内的 submitId 应通过，实际 %v", err)
	}
	future := strconv.FormatInt(now.Add(10*time.Minute).UnixMilli(), 36) + "-future"
	if err := validateSubmitID(future, now, 7); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("未来签发时间应返回 ErrJobInvalid，实际 %v", err)
	}
}
