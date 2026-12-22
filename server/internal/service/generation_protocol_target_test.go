package service

import (
	"errors"
	"strings"
	"testing"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

// 渠道协议与目标接口必须匹配：不能只依赖前端按协议拼 URL。
// 这里用内存 SQLite 走真实 Create，覆盖 OpenAI/Gemini/MJ II/原生/旧 midjourney 的交叉组合。

func seedProtocolChain(t *testing.T, db *gorm.DB, format, modelName string) *GenerationJobService {
	t.Helper()
	seedMidjourneyActionChain(t, db)
	if err := db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Update("api_format", format).Error; err != nil {
		t.Fatalf("设置协议失败: %v", err)
	}
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm-atomic").Update("model_name", modelName).Error; err != nil {
		t.Fatalf("设置模型名失败: %v", err)
	}
	if err := db.Create(&model.User{ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 1000}).Error; err != nil {
		t.Fatalf("建用户失败: %v", err)
	}
	return newAtomicCreateService(t, db)
}

func protocolTargetInput(modelName, targetURL, body string) CreateGenerationJobInput {
	return CreateGenerationJobInput{
		UserID: "u-atomic", UserRole: "user", Kind: model.JobKindImage,
		Model: modelName, CredentialID: "cred-atomic", UserModelID: "um-atomic",
		TargetURL: targetURL, Method: "POST", ContentType: "application/json", Body: []byte(body),
	}
}

func TestCreateRejectsCrossProtocolTargetURL(t *testing.T) {
	const (
		modelName = "test-model"
		prompt    = `{"model":"test-model","prompt":"a cat"}`
	)
	cases := []struct {
		name      string
		apiFormat string
		targetURL string
		body      string
	}{
		{
			name: "OpenAI 渠道打原生接口", apiFormat: "openai",
			targetURL: "https://gateway.example/v1/midjourney/tasks", body: prompt,
		},
		{
			name: "OpenAI 渠道打 MJ Proxy 接口", apiFormat: "openai",
			targetURL: "https://gateway.example/mj/submit/imagine", body: prompt,
		},
		{
			name: "OpenAI 渠道打 Gemini 模型动作", apiFormat: "openai",
			targetURL: "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent", body: prompt,
		},
		{
			name: "MJ II 渠道打原生接口", apiFormat: MidjourneyIIAPIFormat,
			targetURL: "https://anymodelx.com/v1/midjourney/tasks", body: prompt,
		},
		{
			name: "MJ II 渠道打 OpenAI 图片接口", apiFormat: MidjourneyIIAPIFormat,
			targetURL: "https://gateway.example/v1/images/generations", body: prompt,
		},
		{
			name: "原生渠道打 MJ Proxy 接口", apiFormat: MidjourneyNativeAPIFormat,
			targetURL: "https://gateway.example/mj/submit/imagine", body: prompt,
		},
		{
			name: "原生渠道打 Gemini 模型动作", apiFormat: MidjourneyNativeAPIFormat,
			targetURL: "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent", body: prompt,
		},
		{
			name: "原生渠道打原生非创建接口", apiFormat: MidjourneyNativeAPIFormat,
			targetURL: "https://anymodelx.com/v1/midjourney/blend", body: `{"prompt":"a cat"}`,
		},
		{
			name: "Gemini 渠道打 OpenAI 图片接口", apiFormat: "gemini",
			targetURL: "https://gateway.example/v1/images/generations", body: prompt,
		},
		{
			name: "Gemini 渠道打 MJ Proxy 接口", apiFormat: "gemini",
			targetURL: "https://gateway.example/mj/submit/imagine", body: prompt,
		},
		{
			name: "Gemini 渠道打原生接口", apiFormat: "gemini",
			targetURL: "https://anymodelx.com/v1/midjourney/tasks", body: prompt,
		},
		{
			name: "旧 midjourney 渠道打 MJ Proxy 接口", apiFormat: "midjourney",
			targetURL: "https://gateway.example/mj/submit/imagine", body: prompt,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := newSettlementDB(t)
			svc := seedProtocolChain(t, db, tc.apiFormat, modelName)
			_, err := svc.Create(protocolTargetInput(modelName, tc.targetURL, tc.body))
			if !errors.Is(err, ErrJobInvalid) {
				t.Fatalf("跨协议目标应返回 ErrJobInvalid，实际 %v", err)
			}
			var jobs int64
			if err := db.Model(&model.GenerationJob{}).Count(&jobs).Error; err != nil {
				t.Fatal(err)
			}
			if jobs != 0 {
				t.Fatalf("被拒请求不应建任务，实际 %d 条", jobs)
			}
			if consumes := consumeRows(t, db, "u-atomic"); consumes != 0 {
				t.Fatalf("被拒请求不应扣点，实际消费流水 %d 条", consumes)
			}
			if balance := readBalance(t, db, "u-atomic"); balance != 1000 {
				t.Fatalf("余额应保持 1000，实际 %d", balance)
			}
		})
	}
}

func TestCreateAcceptsMatchingProtocolTargetURL(t *testing.T) {
	cases := []struct {
		name      string
		apiFormat string
		targetURL string
		body      string
	}{
		{
			name: "OpenAI 图片接口", apiFormat: "openai",
			targetURL: "https://gateway.example/v1/images/generations",
			body:      `{"model":"test-model","prompt":"a cat"}`,
		},
		{
			name: "Gemini 模型动作", apiFormat: "gemini",
			targetURL: "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent",
			body:      `{"contents":[{"role":"user","parts":[{"text":"a cat"}]}]}`,
		},
		{
			name: "MJ II 提交接口", apiFormat: MidjourneyIIAPIFormat,
			targetURL: "https://gateway.example/mj/submit/imagine",
			body:      `{"prompt":"a cat --ar 9:16"}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := newSettlementDB(t)
			svc := seedProtocolChain(t, db, tc.apiFormat, "test-model")
			view, err := svc.Create(protocolTargetInput("test-model", tc.targetURL, tc.body))
			if err != nil {
				t.Fatalf("匹配协议的目标不应被拒: %v", err)
			}
			if view == nil || view.ID == "" || view.Status != model.JobStatusQueued {
				t.Fatalf("应正常入队，实际 view=%+v", view)
			}
			var jobs int64
			if err := db.Model(&model.GenerationJob{}).Count(&jobs).Error; err != nil || jobs != 1 {
				t.Fatalf("应恰好 1 条任务，jobs=%d err=%v", jobs, err)
			}
			if consumes := consumeRows(t, db, "u-atomic"); consumes != 1 {
				t.Fatalf("正常任务应写入 1 条消费流水，实际 %d", consumes)
			}
		})
	}
}

func TestValidateGenerationProtocolTargetHelpers(t *testing.T) {
	if !isGeminiModelActionURL("https://x/v1beta/models/m:generateContent") ||
		!isGeminiModelActionURL("https://x/v1beta/models/m:predictLongRunning") ||
		!isGeminiModelActionURL("https://x/v1beta/models/m:streamGenerateContent") {
		t.Fatal("应识别 Gemini 模型动作地址")
	}
	if isGeminiModelActionURL("https://x/v1beta/models") {
		t.Fatal("模型列表地址不应识别为 Gemini 模型动作")
	}
	if !isMidjourneySubmitURL("https://x/mj/submit/action") || isMidjourneySubmitURL("https://x/mj/task/1/fetch") {
		t.Fatal("MJ Proxy 提交地址判断错误")
	}
	if err := validateGenerationProtocolTarget("", "https://x/v1/midjourney/tasks"); err != nil {
		t.Fatalf("未知协议（凭据不可用/管理员调试）应跳过交叉校验: %v", err)
	}
	err := validateGenerationProtocolTarget("openai", "https://x/v1/midjourney/tasks")
	if err == nil || !strings.Contains(err.Error(), "不匹配") {
		t.Fatalf("OpenAI 访问原生接口应报协议不匹配，实际 %v", err)
	}
}

func TestCreateRejectsDuplicateJSONBillingFields(t *testing.T) {
	cases := []struct {
		name   string
		target string
		body   string
	}{
		{
			name: "duplicate size", target: "https://gateway.example/v1/images/generations",
			body: `{"model":"test-model","size":"2K","size":"1K","prompt":"a cat"}`,
		},
		{
			name: "duplicate seconds", target: "https://gateway.example/v1/videos",
			body: `{"model":"test-model","seconds":30,"seconds":1}`,
		},
		{
			name: "duplicate parameters durationSeconds", target: "https://gateway.example/v1/videos",
			body: `{"model":"test-model","parameters":{"durationSeconds":30,"durationSeconds":1}}`,
		},
		{
			name: "cross-path size conflict", target: "https://gateway.example/v1/images/generations",
			body: `{"model":"test-model","size":"2K","parameters":{"size":"1K"},"prompt":"a cat"}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := newSettlementDB(t)
			svc := seedProtocolChain(t, db, "openai", "test-model")
			_, err := svc.Create(protocolTargetInput("test-model", tc.target, tc.body))
			if !errors.Is(err, ErrJobInvalid) {
				t.Fatalf("重复计费字段应返回 ErrJobInvalid，实际 %v", err)
			}
			var jobs int64
			if err := db.Model(&model.GenerationJob{}).Count(&jobs).Error; err != nil || jobs != 0 {
				t.Fatalf("被拒请求不应建任务，jobs=%d err=%v", jobs, err)
			}
			if consumes := consumeRows(t, db, "u-atomic"); consumes != 0 {
				t.Fatalf("被拒请求不应扣点，实际消费流水 %d 条", consumes)
			}
			if balance := readBalance(t, db, "u-atomic"); balance != 1000 {
				t.Fatalf("余额应保持 1000，实际 %d", balance)
			}
		})
	}
}

func TestCreateRejectsMalformedBillingJSON(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"trailing comma", `{"model":"test-model","seconds":1,}`},
		{"truncated", `{"model":"test-model","size":`},
		{"trailing garbage", `{"model":"test-model","prompt":"a cat"} garbage`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := newSettlementDB(t)
			svc := seedProtocolChain(t, db, "openai", "test-model")
			_, err := svc.Create(protocolTargetInput("test-model", "https://gateway.example/v1/images/generations", tc.body))
			if !errors.Is(err, ErrJobInvalid) || !strings.Contains(err.Error(), "格式错误") {
				t.Fatalf("非法 JSON 应返回 ErrJobInvalid + JSON 格式错误，实际 %v", err)
			}
			var jobs int64
			if err := db.Model(&model.GenerationJob{}).Count(&jobs).Error; err != nil || jobs != 0 {
				t.Fatalf("被拒请求不应建任务，jobs=%d err=%v", jobs, err)
			}
			if consumes := consumeRows(t, db, "u-atomic"); consumes != 0 {
				t.Fatalf("被拒请求不应扣点，实际消费流水 %d 条", consumes)
			}
			if balance := readBalance(t, db, "u-atomic"); balance != 1000 {
				t.Fatalf("余额应保持 1000，实际 %d", balance)
			}
		})
	}
}
