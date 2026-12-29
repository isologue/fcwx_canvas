package service

import (
	"encoding/json"
	"errors"
	"math"
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
)

func floatPtr(v float64) *float64 { return &v }

func TestMidjourneyFastMultiplierHelpers(t *testing.T) {
	if got := EffectiveMJFastMultiplierBps(0); got != DefaultMJFastMultiplierBps {
		t.Fatalf("未配置倍率应按默认 2 倍，实际 %d", got)
	}
	if got := EffectiveMJFastMultiplierBps(5000); got != MinMJFastMultiplierBps {
		t.Fatalf("异常小倍率至少按 1 倍，实际 %d", got)
	}
	if got := EffectiveMJFastMultiplierBps(999999); got != MaxMJFastMultiplierBps {
		t.Fatalf("异常大倍率应封顶 10 倍，实际 %d", got)
	}
	accepted := map[float64]int64{
		1: 10000, 1.5: 15000, 1.25: 12500, 2: 20000, 10: 100000,
	}
	for value, want := range accepted {
		got, err := NormalizeMJFastMultiplierBps(floatPtr(value))
		if err != nil || got != want {
			t.Fatalf("NormalizeMJFastMultiplierBps(%v) = (%d, %v)，期望 %d", value, got, err, want)
		}
	}
	if got, err := NormalizeMJFastMultiplierBps(nil); err != nil || got != DefaultMJFastMultiplierBps {
		t.Fatalf("未传倍率应默认 2.00，实际 (%d, %v)", got, err)
	}
	for _, value := range []float64{0, 0.99, -2, 10.01, math.NaN(), math.Inf(1)} {
		if _, err := NormalizeMJFastMultiplierBps(floatPtr(value)); err == nil {
			t.Fatalf("非法倍率 %v 应被拒绝", value)
		}
	}
	// 价格向上取整，不能因为小数少扣；0 点保持 0。
	if got := ApplyMJFastMultiplier(0, 15000); got != 0 {
		t.Fatalf("0 点 Fast 仍应为 0，实际 %d", got)
	}
	if got := ApplyMJFastMultiplier(100, 20000); got != 200 {
		t.Fatalf("100 × 2.00 = %d", got)
	}
	if got := ApplyMJFastMultiplier(101, 15000); got != 152 {
		t.Fatalf("101 × 1.50 应向上取整为 152，实际 %d", got)
	}
	if got := ApplyMJFastMultiplier(1, 10001); got != 2 {
		t.Fatalf("1 × 1.0001 应向上取整为 2，实际 %d", got)
	}
	if got := ApplyMJFastMultiplier(100, 0); got != 200 {
		t.Fatalf("未配置倍率按默认 2 倍，实际 %d", got)
	}
}

func TestCreateMidjourneyNativeFastChargesMultiplierAndStoresMode(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "relax")
	svc := newAtomicCreateService(t, db)

	relaxView, err := svc.Create(nativeImagineInput(`{"model":"midjourney","prompt":"a cat"}`))
	if err != nil {
		t.Fatalf("创建 Relax 任务失败: %v", err)
	}
	if relaxView.MidjourneyMode != "relax" {
		t.Fatalf("Relax 任务视图 midjourneyMode = %q", relaxView.MidjourneyMode)
	}
	if balance := readBalance(t, db, "u-atomic"); balance != 900 {
		t.Fatalf("Relax 基础价 100 后余额 = %d，期望 900", balance)
	}

	fastInput := nativeImagineInput(`{"model":"midjourney","prompt":"a cat","mode":"relax"}`)
	fastInput.MidjourneyMode = "fast"
	fastView, err := svc.Create(fastInput)
	if err != nil {
		t.Fatalf("创建 Fast 任务失败: %v", err)
	}
	if fastView.MidjourneyMode != "fast" {
		t.Fatalf("Fast 任务视图 midjourneyMode = %q，期望 fast", fastView.MidjourneyMode)
	}
	var stored model.GenerationJob
	if err := db.Where("id = ?", fastView.ID).First(&stored).Error; err != nil {
		t.Fatalf("读 Fast 任务失败: %v", err)
	}
	if stored.MidjourneyMode != "fast" {
		t.Fatalf("落库 midjourney_mode = %q，期望 fast", stored.MidjourneyMode)
	}
	var body map[string]any
	if err := json.Unmarshal(stored.BodyBytes, &body); err != nil {
		t.Fatalf("解析 Fast 请求体失败: %v", err)
	}
	if body["mode"] != "fast" {
		t.Fatalf("上游 body mode 必须由服务端 speed 写入 fast，实际 %v", body["mode"])
	}
	// 基础价 100 × 2 倍 = 200；余额 900 → 700。
	if balance := readBalance(t, db, "u-atomic"); balance != 700 {
		t.Fatalf("Fast 任务后余额 = %d，期望 700", balance)
	}
	if rows := consumeRows(t, db, "u-atomic"); rows != 2 {
		t.Fatalf("应写入 2 条消费流水，实际 %d", rows)
	}
	// Get / List 的高频列裁剪路径也必须返回 midjourneyMode。
	got, err := svc.Get("u-atomic", fastView.ID)
	if err != nil || got.MidjourneyMode != "fast" {
		t.Fatalf("Get 视图 midjourneyMode = %+v err=%v", got, err)
	}
	list, err := svc.List("u-atomic", 10)
	if err != nil {
		t.Fatalf("List 失败: %v", err)
	}
	modes := map[string]string{}
	for _, item := range list {
		modes[item.ID] = item.MidjourneyMode
	}
	if modes[fastView.ID] != "fast" || modes[relaxView.ID] != "relax" {
		t.Fatalf("List 视图 midjourneyMode = %v", modes)
	}
}

func TestCreateMidjourneyNativeFastUsesUserModelMultiplier(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "relax")
	svc := newAtomicCreateService(t, db)
	if err := db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Update("mj_fast_multiplier_bps", 15000).Error; err != nil {
		t.Fatal(err)
	}
	input := nativeImagineInput(`{"model":"midjourney","prompt":"a cat"}`)
	input.MidjourneyMode = "fast"
	view, err := svc.Create(input)
	if err != nil {
		t.Fatalf("创建 Fast 1.5x 任务失败: %v", err)
	}
	if view.MidjourneyMode != "fast" {
		t.Fatalf("midjourneyMode = %q", view.MidjourneyMode)
	}
	// 100 × 1.50 = 150；余额 1000 → 850。
	if balance := readBalance(t, db, "u-atomic"); balance != 850 {
		t.Fatalf("Fast 1.5x 后余额 = %d，期望 850", balance)
	}
}

func TestCreateMidjourneyNativeFastActionInheritsSourceMode(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "relax")
	seedNativeSourceJob(t, db, "task_parent", `[{"customId":"MJ::JOB::upsample::1::a","label":"U1","operation":"upsample"},{"customId":"MJ::JOB::upscale_hd::1::a","label":"Creative","operation":"upscale_hd"}]`)
	if err := db.Model(&model.GenerationJob{}).Where("id = ?", "job-mj-src").Update("midjourney_mode", "fast").Error; err != nil {
		t.Fatal(err)
	}
	svc := newAtomicCreateService(t, db)
	actionInput := CreateGenerationJobInput{
		UserID: "u-atomic", UserRole: "user", Kind: model.JobKindImage,
		Model: "mj_imagine", CredentialID: "cred-atomic", UserModelID: "um-atomic",
		TargetURL: "https://anymodelx.com/v1/midjourney/tasks/task_parent/actions", Method: "POST", ContentType: "application/json",
		Body: []byte(`{"model":"midjourney","action":"MJ::JOB::upsample::1::a","taskId":"task_parent"}`),
		// 客户端对动作传 relax 也不能覆盖源任务的 fast。
		MidjourneyMode: "relax",
	}
	view, err := svc.Create(actionInput)
	if err != nil {
		t.Fatalf("创建 Fast 源任务动作失败: %v", err)
	}
	if view.MidjourneyMode != "fast" {
		t.Fatalf("动作任务应继承 fast，实际 %q", view.MidjourneyMode)
	}
	// U1 操作价 10 × 2 = 20；余额 1000 → 980。
	if balance := readBalance(t, db, "u-atomic"); balance != 980 {
		t.Fatalf("Fast U1 后余额 = %d，期望 980", balance)
	}
	creative := actionInput
	creative.Body = []byte(`{"model":"midjourney","action":"MJ::JOB::upscale_hd::1::a","taskId":"task_parent"}`)
	if _, err := svc.Create(creative); err != nil {
		t.Fatalf("创建 Fast Creative 动作失败: %v", err)
	}
	// Creative 操作价 90 × 2 = 180；余额 980 → 800。
	if balance := readBalance(t, db, "u-atomic"); balance != 800 {
		t.Fatalf("Fast Creative 后余额 = %d，期望 800", balance)
	}
	var stored model.GenerationJob
	if err := db.Where("user_id = ? AND target_url LIKE ?", "u-atomic", "%/actions").Order("created_at DESC").First(&stored).Error; err != nil {
		t.Fatalf("读动作任务失败: %v", err)
	}
	if stored.MidjourneyMode != "fast" {
		t.Fatalf("落库动作任务 midjourney_mode = %q，期望 fast", stored.MidjourneyMode)
	}
}

func TestCreateMidjourneyNativeSpeedValidationAndNonNativeRejected(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "relax")
	svc := newAtomicCreateService(t, db)
	invalid := nativeImagineInput(`{"model":"midjourney","prompt":"a cat"}`)
	invalid.MidjourneyMode = "turbo"
	if _, err := svc.Create(invalid); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("非法 speed 应返回 ErrJobInvalid，实际 %v", err)
	}
	if balance := readBalance(t, db, "u-atomic"); balance != 1000 {
		t.Fatalf("非法 speed 不应扣点，余额 = %d", balance)
	}
	var jobs int64
	if err := db.Model(&model.GenerationJob{}).Where("user_id = ?", "u-atomic").Count(&jobs).Error; err != nil || jobs != 0 {
		t.Fatalf("非法 speed 不应建任务，jobs=%d err=%v", jobs, err)
	}

	// MJ II（非原生）传 fast 必须拒绝，不能按 Relax 计费却高速执行。
	db2 := newSettlementDB(t)
	seedMidjourneyActionChain(t, db2)
	if err := db2.Create(&model.User{ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 1000}).Error; err != nil {
		t.Fatal(err)
	}
	svc2 := newAtomicCreateService(t, db2)
	nonNative := CreateGenerationJobInput{
		UserID: "u-atomic", UserRole: "user", Kind: model.JobKindImage,
		Model: "mj_imagine", CredentialID: "cred-atomic", UserModelID: "um-atomic",
		TargetURL: "https://direct-iav.moai.wiki/mj/submit/imagine", Method: "POST", ContentType: "application/json",
		Body:           []byte(`{"prompt":"a cat"}`),
		MidjourneyMode: "fast",
	}
	if _, err := svc2.Create(nonNative); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("MJ II 传 fast 应返回 ErrJobInvalid，实际 %v", err)
	}
	if balance := readBalance(t, db2, "u-atomic"); balance != 1000 {
		t.Fatalf("MJ II fast 被拒不应扣点，余额 = %d", balance)
	}
	if rows := consumeRows(t, db2, "u-atomic"); rows != 0 {
		t.Fatalf("MJ II fast 被拒不应写流水，实际 %d", rows)
	}
}

func TestCreateMidjourneyNativeStripsSpeedFlagsAndIgnoresBodyMode(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "relax")
	svc := newAtomicCreateService(t, db)
	input := nativeImagineInput(`{"model":"midjourney","prompt":"a cat --fast --ar 9:16 --relax","mode":"fast"}`)
	// 按钮/请求参数选 Relax：即使 body 伪造 mode=fast、prompt 手写 --fast/--relax，也必须按 Relax + mode=relax。
	input.MidjourneyMode = "relax"
	view, err := svc.Create(input)
	if err != nil {
		t.Fatalf("创建任务失败: %v", err)
	}
	var job model.GenerationJob
	if err := db.Where("id = ?", view.ID).First(&job).Error; err != nil {
		t.Fatal(err)
	}
	if job.MidjourneyMode != "relax" {
		t.Fatalf("落库 midjourney_mode = %q，期望 relax", job.MidjourneyMode)
	}
	var body map[string]any
	if err := json.Unmarshal(job.BodyBytes, &body); err != nil {
		t.Fatal(err)
	}
	if body["mode"] != "relax" || body["prompt"] != "a cat --ar 9:16" {
		t.Fatalf("应忽略 body mode 并剥离 prompt 速度参数，实际 %v", body)
	}
	var params map[string]any
	if err := json.Unmarshal(job.RequestParams, &params); err != nil {
		t.Fatalf("解析调用日志参数失败: %s err=%v", string(job.RequestParams), err)
	}
	if params["model"] != "midjourney" || params["mode"] != "relax" || params["prompt"] != "a cat --ar 9:16" {
		t.Fatalf("Relax 调用日志应记录 model/mode 且 prompt 不带速度参数: %s", string(job.RequestParams))
	}
	// 按 Relax 基础价 100 扣；余额 1000 → 900。
	if balance := readBalance(t, db, "u-atomic"); balance != 900 {
		t.Fatalf("Relax 后余额 = %d，期望 900", balance)
	}

	fast := nativeImagineInput(`{"model":"midjourney","prompt":"a cat --relax --ar 9:16","mode":"relax"}`)
	fast.MidjourneyMode = "fast"
	fastView, err := svc.Create(fast)
	if err != nil {
		t.Fatalf("创建 Fast 任务失败: %v", err)
	}
	if fastView.MidjourneyMode != "fast" {
		t.Fatalf("Fast 视图 = %q", fastView.MidjourneyMode)
	}
	var fastJob model.GenerationJob
	if err := db.Where("id = ?", fastView.ID).First(&fastJob).Error; err != nil {
		t.Fatal(err)
	}
	var fastBody map[string]any
	_ = json.Unmarshal(fastJob.BodyBytes, &fastBody)
	if fastBody["mode"] != "fast" || fastBody["prompt"] != "a cat --ar 9:16" {
		t.Fatalf("Fast 应写入 mode=fast 并剥离 --relax，实际 %v", fastBody)
	}
	var fastParams map[string]any
	if err := json.Unmarshal(fastJob.RequestParams, &fastParams); err != nil {
		t.Fatalf("解析 Fast 调用日志参数失败: %s err=%v", string(fastJob.RequestParams), err)
	}
	if fastParams["model"] != "midjourney" || fastParams["mode"] != "fast" || fastParams["prompt"] != "a cat --ar 9:16" {
		t.Fatalf("Fast 调用日志应记录 model/mode 且 prompt 不带速度参数: %s", string(fastJob.RequestParams))
	}
	// 100 × 2 = 200；余额 900 → 700。
	if balance := readBalance(t, db, "u-atomic"); balance != 700 {
		t.Fatalf("Fast 后余额 = %d，期望 700", balance)
	}
}

func TestEstimateMidjourneyNativeFast(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "relax")
	svc := newAtomicCreateService(t, db)
	base := EstimateMidjourneyInput{
		UserID: "u-atomic", UserRole: "user", UserModelID: "um-atomic", CredentialID: "cred-atomic", ModelName: "mj_imagine",
	}
	relax := base
	relax.Prompt = "a cat"
	relax.MidjourneyMode = "relax"
	if view, err := svc.EstimateMidjourneyImage(relax); err != nil || view.Points != 1 {
		t.Fatalf("Relax 预估 = %+v err=%v，期望 1 点", view, err)
	}
	fast := base
	fast.Prompt = "a cat"
	fast.MidjourneyMode = "fast"
	if view, err := svc.EstimateMidjourneyImage(fast); err != nil || view.Points != 2 {
		t.Fatalf("Fast 预估 = %+v err=%v，期望 2 点", view, err)
	}
	fastHD := fast
	fastHD.Prompt = "a cat --hd"
	if view, err := svc.EstimateMidjourneyImage(fastHD); err != nil || view.Points != 4 {
		t.Fatalf("Fast HD 预估 = %+v err=%v，期望 4 点", view, err)
	}
	invalid := fast
	invalid.MidjourneyMode = "turbo"
	if _, err := svc.EstimateMidjourneyImage(invalid); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("非法 speed 预估应返回 ErrJobInvalid，实际 %v", err)
	}
	if balance := readBalance(t, db, "u-atomic"); balance != 1000 {
		t.Fatalf("预估不应扣点，余额 = %d", balance)
	}
	// 真实扣费必须与 Fast 预估一致：100 × 2 = 200；余额 1000 → 800。
	create := nativeImagineInput(`{"model":"midjourney","prompt":"a cat"}`)
	create.MidjourneyMode = "fast"
	if _, err := svc.Create(create); err != nil {
		t.Fatalf("创建 Fast 任务失败: %v", err)
	}
	if balance := readBalance(t, db, "u-atomic"); balance != 800 {
		t.Fatalf("Fast 实际扣费后余额 = %d，期望 800（与预估一致）", balance)
	}

	// MJ II（非原生）预估传 fast 同样拒绝，不按 Relax 给 Fast 报价。
	db2 := newSettlementDB(t)
	seedMidjourneyActionChain(t, db2)
	svc2 := newAtomicCreateService(t, db2)
	_, err := svc2.EstimateMidjourneyImage(EstimateMidjourneyInput{
		UserID: "u-atomic", UserRole: "user", UserModelID: "um-atomic", CredentialID: "cred-atomic",
		ModelName: "mj_imagine", Prompt: "a cat", MidjourneyMode: "fast",
	})
	if !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("MJ II 预估传 fast 应返回 ErrJobInvalid，实际 %v", err)
	}
}
