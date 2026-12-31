package service

import (
	"encoding/json"
	"errors"
	"testing"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// seedNativeMidjourneyChain 准备一条 Midjourney 原生异步协议的计费链路：
// 密钥协议为 midjourney_native，模型 mj_imagine，用户模型同时配置基础/HD/动作价。
// 速度已改为每次请求显式传 MidjourneyMode，第三个参数仅为兼容旧调用而保留、不再使用。
func seedNativeMidjourneyChain(t *testing.T, db *gorm.DB, _ string) {
	t.Helper()
	// 复用 MJ 链路夹具：它用测试 cipher 加密了密钥，Create 读取协议时需要能解密。
	seedMidjourneyActionChain(t, db)
	must := func(err error, what string) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	}
	must(db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Updates(map[string]any{
		"api_format": MidjourneyNativeAPIFormat,
	}).Error, "设置原生协议与速度")
	must(db.Model(&model.ChannelModel{}).Where("id = ?", "cm-atomic").Update("model_name", "mj_imagine").Error, "设置模型名")
	must(db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{
		"credit_cost":            100,
		"billing_mode":           "per_call",
		"mj_fast_multiplier_bps": 20000,
		"price_tiers":            `{"1K|medium":100,"1K|low":22,"2K|medium":100,"2K|high":200,"mj:imagine":100,"mj:imagine_hd":200,"mj:upsample":10,"mj:upscale_hd":90,"mj:variation":100,"mj:reroll":100,"mj:pan":100,"mj:zoom":100}`,
	}).Error, "设置原生价格档位")
	must(db.Create(&model.User{ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 1000}).Error, "建用户")
}

func nativeImagineInput(body string) CreateGenerationJobInput {
	return CreateGenerationJobInput{
		UserID:       "u-atomic",
		UserRole:     "user",
		Kind:         model.JobKindImage,
		Model:        "mj_imagine",
		CredentialID: "cred-atomic",
		UserModelID:  "um-atomic",
		TargetURL:    "https://anymodelx.com/v1/midjourney/tasks",
		Method:       "POST",
		ContentType:  "application/json",
		Body:         []byte(body),
	}
}

func seedNativeSourceJob(t *testing.T, db *gorm.DB, taskID string, buttons string) {
	t.Helper()
	source := model.GenerationJob{
		ID: "job-mj-src", UserID: "u-atomic", UserRole: "user", Kind: model.JobKindImage,
		Model: "mj_imagine", Status: model.JobStatusSucceeded, Stage: model.JobStageDone,
		TargetURL: "https://anymodelx.com/v1/midjourney/tasks", Method: "POST",
		CredentialID: "cred-atomic", UserModelID: "um-atomic",
		UpstreamTaskID:  taskID,
		RequestParams:   json.RawMessage(`{"prompt":"a cat --hd"}`),
		BodyBytes:       []byte(`{"model":"midjourney","prompt":"a cat --hd","mode":"fast"}`),
		ResultJSON:      json.RawMessage(`{"items":[],"mj":{"taskId":"` + taskID + `","buttons":` + buttons + `}}`),
		ChargeRequestID: "req-src",
	}
	if err := db.Create(&source).Error; err != nil {
		t.Fatalf("写源任务失败: %v", err)
	}
}

func TestCreateMidjourneyNativeImagineNormalizesRequestAndBillsHD(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "fast")
	svc := newAtomicCreateService(t, db)

	input := nativeImagineInput(`{"model":"midjourney","prompt":"a cat --hd","size":"1024x1024","mode":"relax","base64Array":["data:image/png;base64,AAAA"]}`)
	input.MidjourneyMode = "fast"
	view, err := svc.Create(input)
	if err != nil {
		t.Fatalf("创建原生任务失败: %v", err)
	}
	if view.Model != "mj_imagine" {
		t.Fatalf("内部模型应为渠道模型，实际 %q", view.Model)
	}
	var job model.GenerationJob
	if err := db.Where("id = ?", view.ID).First(&job).Error; err != nil {
		t.Fatalf("读任务失败: %v", err)
	}
	var body map[string]any
	if err := json.Unmarshal(job.BodyBytes, &body); err != nil {
		t.Fatalf("解析落库 body 失败: %v", err)
	}
	if body["model"] != "midjourney" || body["mode"] != "fast" || body["prompt"] != "a cat --hd" {
		t.Fatalf("落库 body 应规范化并按请求 speed 写入 mode=fast（忽略 body mode）: %v", body)
	}
	if _, ok := body["size"]; ok {
		t.Fatalf("不应把 size 透传给原生接口: %v", body)
	}
	if refs, ok := body["base64Array"].([]any); !ok || len(refs) != 1 {
		t.Fatalf("base64Array 应保留: %v", body)
	}
	// --hd 按 mj:imagine_hd = 200 分 = 2 点，Fast 2 倍 = 4 点；余额 1000 → 600。
	if balance := readBalance(t, db, "u-atomic"); balance != 600 {
		t.Fatalf("HD Fast 扣点后余额 = %d，期望 600", balance)
	}
	if view.MidjourneyMode != "fast" {
		t.Fatalf("任务视图应返回 midjourneyMode=fast，实际 %q", view.MidjourneyMode)
	}
	var params map[string]any
	if err := json.Unmarshal(job.RequestParams, &params); err != nil {
		t.Fatalf("解析调用日志参数失败: %s err=%v", string(job.RequestParams), err)
	}
	if params["model"] != "midjourney" || params["mode"] != "fast" || params["prompt"] != "a cat --hd" {
		t.Fatalf("调用日志应记录实际上游请求的 model/mode/prompt，实际 %s", string(job.RequestParams))
	}
	if _, ok := params["base64Array"]; ok {
		t.Fatalf("调用日志不应写入 base64Array: %s", string(job.RequestParams))
	}
}

// 调用日志的成功/失败路径都使用任务落库的 request_params：
// Midjourney 原生协议必须能按日志区分 fast/relax，且与 body_bytes、midjourney_mode 一致。
func TestMidjourneyNativeCallLogRequestParamsOnSuccessAndFailure(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "fast")
	svc := newAtomicCreateService(t, db)
	var recorded []RecordAiCallInput
	svc.recordCallLog = func(input RecordAiCallInput) error {
		recorded = append(recorded, input)
		return nil
	}

	fastInput := nativeImagineInput(`{"model":"midjourney","prompt":"a cat --hd","mode":"relax","base64Array":["data:image/png;base64,AAAA"]}`)
	fastInput.MidjourneyMode = "fast"
	// 客户端自报的参数不可信：日志必须使用服务端规范化后的实际上游请求字段。
	fastInput.RequestParams = `{"model":"forged-model","mode":"relax","prompt":"forged prompt"}`
	fastView, err := svc.Create(fastInput)
	if err != nil {
		t.Fatalf("创建 Fast 任务失败: %v", err)
	}
	var fastJob model.GenerationJob
	if err := db.Where("id = ?", fastView.ID).First(&fastJob).Error; err != nil {
		t.Fatalf("读取 Fast 任务失败: %v", err)
	}
	if err := svc.finish(&fastJob, model.JobStatusSucceeded, "", nil); err != nil {
		t.Fatalf("Fast 成功收尾失败: %v", err)
	}

	relaxInput := nativeImagineInput(`{"model":"midjourney","prompt":"a dog --v 9 --fast","mode":"fast","base64Array":["data:image/png;base64,BBBB"]}`)
	relaxInput.MidjourneyMode = "relax"
	relaxView, err := svc.Create(relaxInput)
	if err != nil {
		t.Fatalf("创建 Relax 任务失败: %v", err)
	}
	var relaxJob model.GenerationJob
	if err := db.Where("id = ?", relaxView.ID).First(&relaxJob).Error; err != nil {
		t.Fatalf("读取 Relax 任务失败: %v", err)
	}
	if err := svc.finish(&relaxJob, model.JobStatusFailed, "上游失败", nil); err != nil {
		t.Fatalf("Relax 失败收尾失败: %v", err)
	}

	if len(recorded) != 2 {
		t.Fatalf("成功与失败应各写一条调用日志，实际 %d 条", len(recorded))
	}
	cases := []struct {
		name   string
		record RecordAiCallInput
		job    model.GenerationJob
		status string
		mode   string
		prompt string
	}{
		{name: "success-fast", record: recorded[0], job: fastJob, status: "success", mode: "fast", prompt: "a cat --hd"},
		{name: "failed-relax", record: recorded[1], job: relaxJob, status: "failed", mode: "relax", prompt: "a dog --v 9"},
	}
	for _, tc := range cases {
		params, ok := tc.record.RequestParams.(map[string]any)
		if !ok {
			t.Fatalf("%s requestParams 类型 = %T，期望 map", tc.name, tc.record.RequestParams)
		}
		if tc.record.Status != tc.status || params["model"] != "midjourney" || params["mode"] != tc.mode || params["prompt"] != tc.prompt {
			t.Fatalf("%s 调用日志参数不正确: status=%s params=%v", tc.name, tc.record.Status, params)
		}
		if _, ok := params["base64Array"]; ok {
			t.Fatalf("%s 调用日志不应写入 base64Array: %v", tc.name, params)
		}
		var body map[string]any
		if err := json.Unmarshal(tc.job.BodyBytes, &body); err != nil {
			t.Fatalf("%s 解析 body_bytes 失败: %v", tc.name, err)
		}
		if body["model"] != params["model"] || body["mode"] != params["mode"] || body["prompt"] != params["prompt"] || tc.job.MidjourneyMode != params["mode"] {
			t.Fatalf("%s 调用日志应与 body_bytes/midjourney_mode 一致: params=%v body=%v mode=%s", tc.name, params, body, tc.job.MidjourneyMode)
		}
	}
}

func TestCreateMidjourneyNativeV9BillsHDTier(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "relax")
	svc := newAtomicCreateService(t, db)

	// 新协议支持 V9 HD，按原生 HD 档费率扣点。
	if _, err := svc.Create(nativeImagineInput(`{"model":"midjourney","prompt":"a cat --v 9 --hd"}`)); err != nil {
		t.Fatalf("创建任务失败: %v", err)
	}
	if balance := readBalance(t, db, "u-atomic"); balance != 800 {
		t.Fatalf("V9 HD 应扣 2 点，余额 = %d", balance)
	}
}

func TestCreateMidjourneyNativeActionUsesSourceOperationAndRewritesBody(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "fast")
	seedNativeSourceJob(t, db, "task_parent", `[{"customId":"MJ::JOB::upsample::1::a","label":"U1","operation":"upsample"},{"customId":"MJ::JOB::upscale_hd::1::a","label":"Creative","operation":"upscale_hd"}]`)
	svc := newAtomicCreateService(t, db)

	actionInput := CreateGenerationJobInput{
		UserID: "u-atomic", UserRole: "user", Kind: model.JobKindImage,
		Model: "mj_imagine", CredentialID: "cred-atomic", UserModelID: "um-atomic",
		TargetURL: "https://anymodelx.com/v1/midjourney/tasks/task_parent/actions", Method: "POST", ContentType: "application/json",
		Body: []byte(`{"model":"midjourney","action":"MJ::JOB::upsample::1::a","taskId":"task_parent"}`),
	}
	view, err := svc.Create(actionInput)
	if err != nil {
		t.Fatalf("创建原生动作失败: %v", err)
	}
	var job model.GenerationJob
	if err := db.Where("id = ?", view.ID).First(&job).Error; err != nil {
		t.Fatalf("读任务失败: %v", err)
	}
	if job.TargetURL != "https://anymodelx.com/v1/midjourney/tasks/task_parent/actions" {
		t.Fatalf("动作目标地址 = %q", job.TargetURL)
	}
	var body map[string]any
	_ = json.Unmarshal(job.BodyBytes, &body)
	if body["model"] != "midjourney" || body["action"] != "MJ::JOB::upsample::1::a" {
		t.Fatalf("动作请求体应只保留 model/action: %v", body)
	}
	if _, ok := body["taskId"]; ok {
		t.Fatalf("上游动作体不应带 taskId: %v", body)
	}
	// U1 按 mj:upsample = 10 分 = 0.1 点扣费；不按源任务 --hd 的 2 点。
	if balance := readBalance(t, db, "u-atomic"); balance != 990 {
		t.Fatalf("U1 操作价扣点后余额 = %d，期望 990", balance)
	}

	// Creative/Subtle 高清放大按 mj:upscale_hd = 90 分扣费。
	creative := actionInput
	creative.Body = []byte(`{"model":"midjourney","action":"MJ::JOB::upscale_hd::1::a","taskId":"task_parent"}`)
	creative.Kind = model.JobKindImage
	if _, err := svc.Create(creative); err != nil {
		t.Fatalf("创建高清放大动作失败: %v", err)
	}
	if balance := readBalance(t, db, "u-atomic"); balance != 900 {
		t.Fatalf("Creative 操作价扣点后余额 = %d，期望 900", balance)
	}
}

func TestCreateMidjourneyNativeActionRejectsForgedButtonAndCrossProtocol(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "fast")
	seedNativeSourceJob(t, db, "task_parent", `[{"customId":"MJ::JOB::upsample::1::a","label":"U1","operation":"upsample"}]`)
	svc := newAtomicCreateService(t, db)

	forged := CreateGenerationJobInput{
		UserID: "u-atomic", UserRole: "user", Kind: model.JobKindImage,
		Model: "mj_imagine", CredentialID: "cred-atomic", UserModelID: "um-atomic",
		TargetURL: "https://anymodelx.com/v1/midjourney/tasks/task_parent/actions", Method: "POST", ContentType: "application/json",
		Body: []byte(`{"model":"midjourney","action":"MJ::JOB::upscale_hd::9::forged","taskId":"task_parent"}`),
	}
	if _, err := svc.Create(forged); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("伪造/不属于源任务的按钮应返回 ErrJobInvalid，实际 %v", err)
	}
	if consumeRows(t, db, "u-atomic") != 0 {
		t.Fatal("被拒的动作不应扣点")
	}

	// 源任务是 MJ Proxy 时，原生动作入口不能拿它当源任务。
	proxySource := model.GenerationJob{
		ID: "job-proxy-src", UserID: "u-atomic", UserRole: "user", Kind: model.JobKindImage,
		Model: "mj_imagine", Status: model.JobStatusSucceeded, Stage: model.JobStageDone,
		TargetURL: "https://api2.duolapi.cn/mj/submit/imagine", Method: "POST",
		CredentialID: "cred-other", UpstreamTaskID: "task_proxy",
		ResultJSON:      json.RawMessage(`{"items":[],"mj":{"taskId":"task_proxy","buttons":[{"customId":"MJ::JOB::upsample::1::a","label":"U1"}]}}`),
		ChargeRequestID: "req-proxy",
	}
	if err := db.Create(&proxySource).Error; err != nil {
		t.Fatalf("写 proxy 源任务失败: %v", err)
	}
	cross := forged
	cross.Body = []byte(`{"model":"midjourney","action":"MJ::JOB::upsample::1::a","taskId":"task_proxy"}`)
	if _, err := svc.Create(cross); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("跨协议源任务应被拒绝，实际 %v", err)
	}
	if consumeRows(t, db, "u-atomic") != 0 {
		t.Fatal("跨协议动作不应扣点")
	}
}

func TestCreateMidjourneyNativeRejectsWrongTargetAndBodyModel(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "relax")
	svc := newAtomicCreateService(t, db)

	wrongTarget := nativeImagineInput(`{"model":"midjourney","prompt":"a cat"}`)
	wrongTarget.TargetURL = "https://anymodelx.com/mj/submit/imagine"
	if _, err := svc.Create(wrongTarget); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("原生协议打到 MJ Proxy 地址应被拒绝，实际 %v", err)
	}
	wrongModel := nativeImagineInput(`{"model":"gpt-image-2","prompt":"a cat"}`)
	if _, err := svc.Create(wrongModel); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("原生协议伪造其它模型应被拒绝，实际 %v", err)
	}
	if consumeRows(t, db, "u-atomic") != 0 {
		t.Fatal("被拒请求不应扣点")
	}
}

func TestEstimateMidjourneyNativeUsesOperationTiers(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "fast")
	svc := newAtomicCreateService(t, db)
	base := EstimateMidjourneyInput{UserID: "u-atomic", UserRole: "user", UserModelID: "um-atomic", CredentialID: "cred-atomic", ModelName: "mj_imagine"}

	normal := base
	normal.Prompt = "a cat --ar 21:9 --q 2"
	view, err := svc.EstimateMidjourneyImage(normal)
	if err != nil || view.Points != 1 {
		t.Fatalf("标准预估 = %+v err=%v，期望 1 点", view, err)
	}
	hd := base
	hd.Prompt = "a cat --hd"
	view, err = svc.EstimateMidjourneyImage(hd)
	if err != nil || view.Points != 2 {
		t.Fatalf("HD 预估 = %+v err=%v，期望 2 点", view, err)
	}
	v9 := base
	v9.Prompt = "a cat --v 9"
	view, err = svc.EstimateMidjourneyImage(v9)
	if err != nil || view.Points != 1 {
		t.Fatalf("V9 预估 = %+v err=%v，期望 1 点", view, err)
	}
	if balance := readBalance(t, db, "u-atomic"); balance != 1000 {
		t.Fatalf("预估不应扣点，余额 = %d", balance)
	}
}

func TestCreateMidjourneyNativeActionRejectsOperationMismatch(t *testing.T) {
	db := newSettlementDB(t)
	seedNativeMidjourneyChain(t, db, "fast")
	// 上游/脏数据把 upscale_hd 按钮标成便宜的 upsample：动作计费必须拒绝，不能按 upsample 收。
	seedNativeSourceJob(t, db, "task_parent", `[{"customId":"MJ::JOB::upscale_hd::1::a","label":"Creative","operation":"upsample"}]`)
	svc := newAtomicCreateService(t, db)

	input := CreateGenerationJobInput{
		UserID: "u-atomic", UserRole: "user", Kind: model.JobKindImage,
		Model: "mj_imagine", CredentialID: "cred-atomic", UserModelID: "um-atomic",
		TargetURL: "https://anymodelx.com/v1/midjourney/tasks/task_parent/actions", Method: "POST", ContentType: "application/json",
		Body: []byte(`{"model":"midjourney","action":"MJ::JOB::upscale_hd::1::a","taskId":"task_parent"}`),
	}
	if _, err := svc.Create(input); !errors.Is(err, ErrJobInvalid) {
		t.Fatalf("operation 与 customId 冲突的动作应被拒绝，实际 %v", err)
	}
	if consumeRows(t, db, "u-atomic") != 0 {
		t.Fatal("被拒动作不应扣点")
	}
}

func TestNativeV9QuoteCreateAndActionPriceParity(t *testing.T) {
	for _, tc := range []struct {
		prompt, speed string
		expected      int64
	}{
		{"a cat --v 9 --hd", "relax", 200},
		{"a cat --v 9 --thinking", "fast", 500},
		{"a cat --v 9 --hd --thinking", "relax", 350},
		{"a cat --v 9 --draft", "relax", 50},
		{"a cat --v 9 --thinking 0", "relax", 100},
	} {
		t.Run(tc.prompt+" "+tc.speed, func(t *testing.T) {
			db := newSettlementDB(t)
			seedNativeMidjourneyChain(t, db, "relax")
			svc := newAtomicCreateService(t, db)
			estimate, err := svc.EstimateMidjourneyImage(EstimateMidjourneyInput{UserID: "u-atomic", UserRole: "user", UserModelID: "um-atomic", CredentialID: "cred-atomic", ModelName: "mj_imagine", Prompt: tc.prompt, MidjourneyMode: tc.speed})
			if err != nil || estimate.Points != CentsToCredits(tc.expected) {
				t.Fatalf("quote=%+v err=%v", estimate, err)
			}
			payload, _ := json.Marshal(map[string]any{"prompt": tc.prompt})
			input := nativeImagineInput(string(payload))
			input.MidjourneyMode = tc.speed
			view, err := svc.Create(input)
			if err != nil {
				t.Fatal(err)
			}
			if balance := readBalance(t, db, "u-atomic"); balance != 1000-tc.expected {
				t.Fatalf("balance=%d", balance)
			}
			var job model.GenerationJob
			if err := db.Where("id = ?", view.ID).First(&job).Error; err != nil {
				t.Fatal(err)
			}
			var body map[string]any
			_ = json.Unmarshal(job.BodyBytes, &body)
			if body["fullActions"] != true || body["mode"] != tc.speed {
				t.Fatalf("body=%v", body)
			}
		})
	}
	for _, tc := range []struct {
		op, prompt string
		cost       int64
	}{
		{"reroll", "a cat --v 9 --hd --thinking", 350},
		{"variation", "a cat --v 9 --hd --thinking", 200},
		{"upscale_4k", "a cat --v 9 --hd", 250},
		{"pan", "a cat --v 9", 110},
	} {
		t.Run(tc.op, func(t *testing.T) {
			db := newSettlementDB(t)
			seedNativeMidjourneyChain(t, db, "relax")
			actionID := "MJ::JOB::" + tc.op + "::1::a"
			buttons, _ := json.Marshal([]map[string]any{{"customId": actionID, "label": tc.op, "operation": tc.op}})
			seedNativeSourceJob(t, db, "task_parent", string(buttons))
			params, _ := json.Marshal(map[string]any{"prompt": tc.prompt})
			if err := db.Model(&model.GenerationJob{}).Where("id = ?", "job-mj-src").Update("request_params_json", params).Error; err != nil {
				t.Fatal(err)
			}
			svc := newAtomicCreateService(t, db)
			payload, _ := json.Marshal(map[string]any{"taskId": "task_parent", "action": actionID, "operation": "upsample", "prompt": "cheap"})
			input := nativeImagineInput(string(payload))
			input.TargetURL += "/task_parent/actions"
			if _, err := svc.Create(input); err != nil {
				t.Fatal(err)
			}
			if balance := readBalance(t, db, "u-atomic"); balance != 1000-tc.cost {
				t.Fatalf("balance=%d expected=%d", balance, 1000-tc.cost)
			}
		})
	}
}
