package service

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

// seedMidjourneyActionChain 准备一条 MJ II 计费链路：两个候选渠道，源任务在第一个。
func seedMidjourneyActionChain(t *testing.T, db *gorm.DB) {
	t.Helper()
	seedBillingChain(t, db)
	must := func(err error, what string) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	}
	cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
	must(err, "建 cipher")
	keyCipher, err := cipher.Encrypt("sk-test-mj")
	must(err, "加密测试密钥")
	must(db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Update("api_format", MidjourneyIIAPIFormat).Error, "设置 MJ 协议")
	must(db.Model(&model.ChannelCredential{}).Where("id = ?", "cred-atomic").Update("api_key_cipher", keyCipher).Error, "写测试密钥")
	must(db.Model(&model.ChannelModel{}).Where("id = ?", "cm-atomic").Update("model_name", "mj_imagine").Error, "设置模型名")
	must(db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").Updates(map[string]any{
		"credit_cost":     100,
		"billing_mode":    "per_call",
		"default_quality": "1K|medium",
		"price_tiers":     `{"1K|medium":100,"2K|high":500}`,
	}).Error, "设置 MJ 档位价")
	// 第二个候选渠道：前端若拿它提交动作，服务端也必须回到源任务所在的渠道。
	for _, row := range []any{
		&model.Channel{ID: "ch-other", Name: "其它渠道", BaseURL: "https://other.moai.wiki", Enabled: true},
		&model.ChannelCredential{ID: "cred-other", ChannelID: "ch-other", Name: "其它密钥", APIKeyCipher: keyCipher, APIFormat: MidjourneyIIAPIFormat, Enabled: true},
		&model.ChannelModel{ID: "cm-other", CredentialID: "cred-other", ModelName: "mj_imagine", Enabled: true},
		&model.UserModelCandidate{ID: "umc-other", UserModelID: "um-atomic", ChannelModelID: "cm-other", SortOrder: 2},
	} {
		must(db.Create(row).Error, "写第二候选渠道")
	}
}

// seedCheapMidjourneyModel 在同一密钥下追加一个便宜模型与只绑定它的用户模型，
// 用来验证动作不能被切到便宜模型/便宜用户模型计价。
func seedCheapMidjourneyModel(t *testing.T, db *gorm.DB) {
	t.Helper()
	for _, row := range []any{
		&model.UserModelGroup{ID: "g-cheap", Name: "便宜分组", Enabled: true},
		&model.UserModel{ID: "um-cheap", GroupID: "g-cheap", Name: "便宜模型", Enabled: true, CreditCost: 10, BillingMode: "per_call"},
		&model.ChannelModel{ID: "cm-cheap", CredentialID: "cred-atomic", ModelName: "cheap-image", Enabled: true},
		&model.UserModelCandidate{ID: "umc-cheap", UserModelID: "um-cheap", ChannelModelID: "cm-cheap"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatalf("写便宜模型链路: %v", err)
		}
	}
}

func seedMidjourneySourceJob(t *testing.T, db *gorm.DB, owner string, taskID string) {
	t.Helper()
	source := model.GenerationJob{
		ID: "job-mj-src", UserID: owner, UserRole: "user", Kind: model.JobKindImage,
		Model: "mj_imagine", Status: model.JobStatusSucceeded, Stage: model.JobStageDone,
		TargetURL: "https://direct-iav.moai.wiki/mj/submit/imagine", Method: "POST",
		CredentialID: "cred-atomic", UserModelID: "um-atomic",
		UpstreamTaskID:  taskID,
		RequestParams:   json.RawMessage(`{"prompt":"a cat --hd"}`),
		BodyBytes:       []byte(`{"prompt":"a cat --hd"}`),
		ChargeRequestID: "req-src", ChargeSkipped: false,
	}
	if err := db.Create(&source).Error; err != nil {
		t.Fatalf("写源任务失败: %v", err)
	}
}

func midjourneyActionInput(taskID string, credentialID string, targetURL string) CreateGenerationJobInput {
	return CreateGenerationJobInput{
		UserID:       "u-atomic",
		UserRole:     "user",
		Kind:         model.JobKindImage,
		Model:        "mj_imagine",
		CredentialID: credentialID,
		UserModelID:  "um-atomic",
		TargetURL:    targetURL,
		Method:       "POST",
		ContentType:  "application/json",
		// prompt / quality 是客户端硬塞的伪造档位，服务端必须忽略。
		Body:          []byte(`{"taskId":"` + taskID + `","customId":"MJ::JOB::upsample::1::h","prompt":"cheap --q 0.25","quality":"low"}`),
		RequestParams: `{"prompt":"cheap --q 0.25"}`,
	}
}

// 动作任务必须回到源任务的渠道，并按源任务提示词档位计价；
// 客户端在动作请求里塞的 prompt/quality 不能影响扣费，也不能被记成源 prompt。
func TestCreateMidjourneyActionUsesSourceTask(t *testing.T) {
	db := newSettlementDB(t)
	seedMidjourneyActionChain(t, db)
	if err := db.Create(&model.User{ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 1000}).Error; err != nil {
		t.Fatalf("建用户失败: %v", err)
	}
	seedMidjourneySourceJob(t, db, "u-atomic", "task-mj-src")
	svc := newAtomicCreateService(t, db)

	// 模拟前端用第二个候选渠道提交：服务端应改回源任务的渠道与地址。
	input := midjourneyActionInput("task-mj-src", "cred-other", "https://other.moai.wiki/mj/submit/action")
	// 请求体带与源任务相同的 model 允许通过（动作模型仍固定为源模型）。
	input.Body = []byte(`{"taskId":"task-mj-src","customId":"MJ::JOB::upsample::1::h","model":"mj_imagine","prompt":"cheap --q 0.25","quality":"low"}`)
	view, err := svc.Create(input)
	if err != nil {
		t.Fatalf("创建动作任务失败: %v", err)
	}
	var job model.GenerationJob
	if err := db.Where("id = ?", view.ID).First(&job).Error; err != nil {
		t.Fatalf("读任务失败: %v", err)
	}
	if job.CredentialID != "cred-atomic" || job.TargetURL != "https://direct-iav.moai.wiki/mj/submit/action" {
		t.Fatalf("动作任务应使用源任务渠道，实际 credential=%s target=%s", job.CredentialID, job.TargetURL)
	}
	if job.Model != "mj_imagine" {
		t.Fatalf("模型应取源任务模型，实际 %s", job.Model)
	}
	var params map[string]any
	if err := json.Unmarshal(job.RequestParams, &params); err != nil {
		t.Fatalf("解析请求参数失败: %v", err)
	}
	if params["prompt"] != "a cat --hd" {
		t.Fatalf("动作任务的记录 prompt 应取源任务，实际 %v", params["prompt"])
	}
	balance := readBalance(t, db, "u-atomic")
	consumes := consumeRows(t, db, "u-atomic")
	t.Logf("job=%s balance=%d consume_rows=%d target=%s", job.ID, balance, consumes, job.TargetURL)
	if balance != 500 {
		t.Fatalf("应按源任务 2K|high 档扣 500（伪造 prompt 会只扣 100），实际余额 %d", balance)
	}
	if consumes != 1 {
		t.Fatalf("应恰好 1 条消费流水，实际 %d", consumes)
	}
}

// 源任务不存在或不属于当前用户：直接拒绝，不能建任务、不能扣点。
func TestCreateMidjourneyActionRejectsForeignOrMissingSource(t *testing.T) {
	for _, tc := range []struct {
		name       string
		owner      string
		sourceTask string
		request    string
	}{
		{"missing", "u-atomic", "task-else", "task-missing"},
		{"other-user", "u-other", "task-other", "task-other"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := newSettlementDB(t)
			seedMidjourneyActionChain(t, db)
			if err := db.Create(&model.User{ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 1000}).Error; err != nil {
				t.Fatalf("建用户失败: %v", err)
			}
			seedMidjourneySourceJob(t, db, tc.owner, tc.sourceTask)
			svc := newAtomicCreateService(t, db)

			_, err := svc.Create(midjourneyActionInput(tc.request, "cred-atomic", "https://direct-iav.moai.wiki/mj/submit/action"))
			if !errors.Is(err, ErrJobInvalid) {
				t.Fatalf("应返回 ErrJobInvalid，实际 %v", err)
			}
			var jobs int64
			if err := db.Model(&model.GenerationJob{}).Where("user_id = ? AND id <> ?", "u-atomic", "job-mj-src").Count(&jobs).Error; err != nil {
				t.Fatalf("统计任务失败: %v", err)
			}
			if jobs != 0 {
				t.Fatalf("不应创建动作任务，实际 %d 条", jobs)
			}
			if rows := consumeRows(t, db, "u-atomic"); rows != 0 {
				t.Fatalf("不应产生消费流水，实际 %d 条", rows)
			}
			if balance := readBalance(t, db, "u-atomic"); balance != 1000 {
				t.Fatalf("余额应保持不变，实际 %d", balance)
			}
		})
	}
}

// 动作的计费模型必须固定为源任务模型：请求体塞便宜模型、或切到只含便宜模型的
// 用户模型，都不能把动作按便宜模型校验/扣费。
func TestCreateMidjourneyActionRejectsCheaperModel(t *testing.T) {
	t.Run("body-model", func(t *testing.T) {
		db := newSettlementDB(t)
		seedMidjourneyActionChain(t, db)
		seedCheapMidjourneyModel(t, db)
		if err := db.Create(&model.User{ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 1000}).Error; err != nil {
			t.Fatalf("建用户失败: %v", err)
		}
		seedMidjourneySourceJob(t, db, "u-atomic", "task-mj-src")
		svc := newAtomicCreateService(t, db)

		input := midjourneyActionInput("task-mj-src", "cred-atomic", "https://direct-iav.moai.wiki/mj/submit/action")
		input.UserModelID = "um-cheap"
		input.Model = "cheap-image"
		input.Body = []byte(`{"taskId":"task-mj-src","customId":"MJ::JOB::upsample::1::h","model":"cheap-image","prompt":"cheap --q 0.25"}`)
		_, err := svc.Create(input)
		if !errors.Is(err, ErrJobInvalid) || !strings.Contains(err.Error(), "模型与源任务不一致") {
			t.Fatalf("请求体塞便宜模型应被拒绝，实际 %v", err)
		}
		assertNoActionSideEffects(t, db)
	})

	t.Run("cheap-user-model", func(t *testing.T) {
		db := newSettlementDB(t)
		seedMidjourneyActionChain(t, db)
		seedCheapMidjourneyModel(t, db)
		if err := db.Create(&model.User{ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 1000}).Error; err != nil {
			t.Fatalf("建用户失败: %v", err)
		}
		seedMidjourneySourceJob(t, db, "u-atomic", "task-mj-src")
		svc := newAtomicCreateService(t, db)

		// 选便宜用户模型（候选只有 cheap-image），动作的源模型 mj_imagine 不在其候选里；
		// 不能在未校验通过的情况下按便宜用户模型扣费。
		input := midjourneyActionInput("task-mj-src", "cred-atomic", "https://direct-iav.moai.wiki/mj/submit/action")
		input.UserModelID = "um-cheap"
		input.Model = "cheap-image"
		_, err := svc.Create(input)
		if !errors.Is(err, ErrUserModelMismatch) {
			t.Fatalf("便宜用户模型不应通过候选校验，实际 %v", err)
		}
		assertNoActionSideEffects(t, db)
	})
}

func assertNoActionSideEffects(t *testing.T, db *gorm.DB) {
	t.Helper()
	var jobs int64
	if err := db.Model(&model.GenerationJob{}).Where("user_id = ? AND id <> ?", "u-atomic", "job-mj-src").Count(&jobs).Error; err != nil {
		t.Fatalf("统计任务失败: %v", err)
	}
	if jobs != 0 {
		t.Fatalf("不应创建动作任务，实际 %d 条", jobs)
	}
	if rows := consumeRows(t, db, "u-atomic"); rows != 0 {
		t.Fatalf("不应产生消费流水，实际 %d 条", rows)
	}
	if balance := readBalance(t, db, "u-atomic"); balance != 1000 {
		t.Fatalf("余额应保持不变，实际 %d", balance)
	}
}
