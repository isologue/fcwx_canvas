package service

import (
	"encoding/json"
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

// 使用真实 Plan、加密绑定与 SQL 候选链；指定分组，无需访问真实 MOAI。
func newBYOKMidjourneyService(t *testing.T, balance int64) *GenerationJobService {
	t.Helper()
	db := newSettlementDB(t)
	seedMidjourneyActionChain(t, db)
	seedCheapMidjourneyModel(t, db)
	if err := db.AutoMigrate(&model.RelayBinding{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.User{
		ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: balance,
	}).Error; err != nil {
		t.Fatal(err)
	}
	seedMidjourneySourceJob(t, db, "u-atomic", "task-mj-src")
	cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
	if err != nil {
		t.Fatal(err)
	}
	token, err := cipher.Encrypt("byok-test-token")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.RelayBinding{
		ID: "binding-test", UserID: "u-atomic", BaseURL: "https://relay.moai.wiki",
		AccessTokenCipher: token, Status: "active",
		GroupsJSON: json.RawMessage(`[{"name":"mj-test","ratio":1}]`),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Channel{}).Where("id = ?", "ch-atomic").
		Update("base_url", "https://direct-iav.moai.wiki").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ChannelModel{}).Where("model_name = ?", "mj_imagine").
		Update("relay_group", "mj-test").Error; err != nil {
		t.Fatal(err)
	}
	svc := newAtomicCreateService(t, db)
	svc.wallet = NewWalletService(db, cipher, nil, &RelaySettingsService{
		db: db, cachedAt: time.Now(),
		cached: RelaySettings{BaseURL: "https://relay.moai.wiki", HostPatterns: "*.moai.wiki"},
	})
	route, applicable, err := svc.wallet.Plan("u-atomic", "cred-atomic", "mj_imagine")
	if err != nil || !applicable || route == nil || route.BindingID != "binding-test" {
		t.Fatalf("测试必须真实命中 BYOK: route=%+v applicable=%v err=%v", route, applicable, err)
	}
	return svc
}

func byokMidjourneyInput(action bool) CreateGenerationJobInput {
	if action {
		// 动作回源后必须校验源渠道，不能用提交时的另一个候选蒙混过关。
		return midjourneyActionInput("task-mj-src", "cred-other", "https://other.moai.wiki/mj/submit/action")
	}
	input := atomicCreateInput()
	input.Model = "mj_imagine"
	input.TargetURL = "https://direct-iav.moai.wiki/mj/submit/imagine"
	input.Body = []byte(`{"prompt":"a cat --hd"}`)
	return input
}

// BYOK 只豁免平台扣点，不豁免启用状态及「密钥 + 模型」候选授权。
func TestBYOKGenerationRequiresUserModelCandidate(t *testing.T) {
	cases := []struct {
		name        string
		userModelID string
		change      string
		want        error
	}{
		{"missing", "", "", ErrUserModelRequired},
		{"unknown", "um-missing", "", ErrUserModelUnavailable},
		{"disabled-model", "um-atomic", "UPDATE user_models SET enabled = false WHERE id = 'um-atomic'", ErrUserModelUnavailable},
		{"disabled-group", "um-atomic", "UPDATE user_model_groups SET enabled = false WHERE id = 'g-atomic'", ErrUserModelUnavailable},
		{"other-model", "um-cheap", "", ErrUserModelMismatch},
		{"other-credential-only", "um-atomic", "DELETE FROM user_model_candidates WHERE id = 'umc-atomic'", ErrUserModelMismatch},
		{"disabled-channel-model", "um-atomic", "UPDATE channel_models SET enabled = false WHERE id = 'cm-atomic'", ErrUserModelMismatch},
		{"disabled-credential", "um-atomic", "UPDATE channel_credentials SET enabled = false WHERE id = 'cred-atomic'", ErrUserModelMismatch},
		{"disabled-channel", "um-atomic", "UPDATE channels SET enabled = false WHERE id = 'ch-atomic'", ErrUserModelMismatch},
	}
	for _, flow := range []string{"imagine", "action", "estimate"} {
		for _, tc := range cases {
			t.Run(flow+"/"+tc.name, func(t *testing.T) {
				svc := newBYOKMidjourneyService(t, 1000)
				if tc.change != "" {
					if err := svc.db.Exec(tc.change).Error; err != nil {
						t.Fatal(err)
					}
				}
				var err error
				if flow == "estimate" {
					_, err = svc.EstimateMidjourneyImage(EstimateMidjourneyInput{
						UserID: "u-atomic", UserRole: "user", UserModelID: tc.userModelID,
						CredentialID: "cred-atomic", ModelName: "mj_imagine", Prompt: "a cat --hd",
					})
				} else {
					input := byokMidjourneyInput(flow == "action")
					input.UserModelID = tc.userModelID
					_, err = svc.Create(input)
				}
				want := tc.want
				// 动作回源会先拒绝已停用的源渠道/密钥。
				if flow == "action" && (tc.name == "disabled-credential" || tc.name == "disabled-channel") {
					want = ErrJobInvalid
				}
				if !errors.Is(err, want) {
					t.Errorf("应拒绝 BYOK 越权: want=%v got=%v", want, err)
				}
				assertNoActionSideEffects(t, svc.db)
				var transactions int64
				if err := svc.db.Model(&model.CreditTransaction{}).Where("user_id = ?", "u-atomic").Count(&transactions).Error; err != nil || transactions != 0 {
					t.Fatalf("拒绝请求不能写消费或退款流水: rows=%d err=%v", transactions, err)
				}
			})
		}
	}
}

// BYOK 代理写请求与生成任务共用同一授权校验：只校验、不扣点；管理员不选用户模型仍放行。
func TestAuthorizeGenerationWriteSharedByProxy(t *testing.T) {
	base := func() ChargeForGenerationInput {
		return ChargeForGenerationInput{
			UserID: "u-atomic", Role: "user", CredentialID: "cred-atomic",
			ModelName: "mj_imagine", UserModelID: "um-atomic", BillableWrite: false,
		}
	}
	cases := []struct {
		name   string
		change string
		mutate func(*ChargeForGenerationInput)
		want   error
	}{
		{"valid", "", func(in *ChargeForGenerationInput) { in.BillableWrite = false }, nil},
		{"missing-um", "", func(in *ChargeForGenerationInput) { in.UserModelID = "" }, ErrUserModelRequired},
		{"unknown-um", "", func(in *ChargeForGenerationInput) { in.UserModelID = "um-missing" }, ErrUserModelUnavailable},
		{"disabled-model", "UPDATE user_models SET enabled = false WHERE id = 'um-atomic'", nil, ErrUserModelUnavailable},
		{"disabled-group", "UPDATE user_model_groups SET enabled = false WHERE id = 'g-atomic'", nil, ErrUserModelUnavailable},
		{"cheap-model-only", "", func(in *ChargeForGenerationInput) { in.UserModelID = "um-cheap" }, ErrUserModelMismatch},
		{"disabled-channel-model", "UPDATE channel_models SET enabled = false WHERE id = 'cm-atomic'", nil, ErrUserModelMismatch},
		{"disabled-credential", "UPDATE channel_credentials SET enabled = false WHERE id = 'cred-atomic'", nil, ErrUserModelMismatch},
		{"disabled-channel", "UPDATE channels SET enabled = false WHERE id = 'ch-atomic'", nil, ErrUserModelMismatch},
		{"missing-model", "", func(in *ChargeForGenerationInput) { in.ModelName = "" }, ErrModelUnidentifiable},
		{"admin-no-um", "", func(in *ChargeForGenerationInput) { in.Role = "admin"; in.UserModelID = "" }, nil},
		{"admin-invalid-um", "", func(in *ChargeForGenerationInput) { in.Role = "admin"; in.UserModelID = "um-missing" }, ErrUserModelUnavailable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := newBYOKMidjourneyService(t, 1000)
			if tc.change != "" {
				if err := svc.db.Exec(tc.change).Error; err != nil {
					t.Fatal(err)
				}
			}
			input := base()
			if tc.mutate != nil {
				tc.mutate(&input)
			}
			// 即使调用方误传 BillableWrite=false，共享授权也必须按写请求校验。
			err := svc.credits.AuthorizeGenerationWrite(input)
			if tc.want == nil {
				if err != nil {
					t.Fatalf("应通过授权校验，实际 %v", err)
				}
			} else if !errors.Is(err, tc.want) {
				t.Fatalf("授权错误 = %v，期望 %v", err, tc.want)
			}
			// 授权校验绝不扣点、不写流水。
			var transactions int64
			if err := svc.db.Model(&model.CreditTransaction{}).Where("user_id = ?", "u-atomic").Count(&transactions).Error; err != nil || transactions != 0 {
				t.Fatalf("授权校验不能写点数流水: rows=%d err=%v", transactions, err)
			}
			if balance := readBalance(t, svc.db, "u-atomic"); balance != 1000 {
				t.Fatalf("授权校验不能改变余额，实际 %d", balance)
			}
		})
	}
}

// 正常 BYOK 即使平台余额为零也能创建任务；预估/入队都不能写消费或退款流水。
func TestBYOKGenerationValidCandidateSkipsPlatformCharge(t *testing.T) {
	for _, balance := range []int64{0, 1000} {
		for _, flow := range []string{"imagine", "action"} {
			t.Run(flow+"/"+strconv.FormatInt(balance, 10), func(t *testing.T) {
				svc := newBYOKMidjourneyService(t, balance)
				estimate, err := svc.EstimateMidjourneyImage(EstimateMidjourneyInput{
					UserID: "u-atomic", UserRole: "user", UserModelID: "um-atomic",
					CredentialID: "cred-atomic", ModelName: "mj_imagine", Prompt: "a cat --hd",
				})
				if err != nil || estimate == nil || !estimate.Byok || estimate.Points != 0 {
					t.Fatalf("合法 BYOK 预估应为零点: view=%+v err=%v", estimate, err)
				}
				var jobs int64
				if err := svc.db.Model(&model.GenerationJob{}).Where("id <> ?", "job-mj-src").Count(&jobs).Error; err != nil || jobs != 0 {
					t.Fatalf("预估不能建任务: jobs=%d err=%v", jobs, err)
				}
				view, err := svc.Create(byokMidjourneyInput(flow == "action"))
				if err != nil {
					t.Fatal(err)
				}
				var job model.GenerationJob
				if err := svc.db.First(&job, "id = ?", view.ID).Error; err != nil {
					t.Fatal(err)
				}
				var groups []string
				if err := json.Unmarshal(job.BYOKGroups, &groups); err != nil {
					t.Fatal(err)
				}
				if job.Status != model.JobStatusQueued || !job.ChargeSkipped || job.BYOKBindingID != "binding-test" ||
					job.CredentialID != "cred-atomic" || job.Model != "mj_imagine" || len(groups) != 1 || groups[0] != "mj-test" || !view.BYOK {
					t.Fatalf("BYOK 入队状态错误: %+v groups=%v", job, groups)
				}
				if got := readBalance(t, svc.db, "u-atomic"); got != balance {
					t.Fatalf("BYOK 不应扣平台余额: want=%d got=%d", balance, got)
				}
				var transactions int64
				if err := svc.db.Model(&model.CreditTransaction{}).Where("user_id = ?", "u-atomic").Count(&transactions).Error; err != nil || transactions != 0 {
					t.Fatalf("BYOK 不应有任何点数流水: rows=%d err=%v", transactions, err)
				}
			})
		}
	}
}
