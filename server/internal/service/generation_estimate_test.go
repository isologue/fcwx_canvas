package service

import (
	"errors"
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
)

// Midjourney II 文生图费用预估必须与真实扣费使用同一套档位与候选校验，但不扣点、不建任务。
func TestEstimateMidjourneyImage(t *testing.T) {
	db := newSettlementDB(t)
	seedMidjourneyActionChain(t, db)
	if err := db.Create(&model.User{
		ID: "u-atomic", Username: "atomic", PasswordHash: "x", CreditBalance: 500,
	}).Error; err != nil {
		t.Fatalf("建用户失败: %v", err)
	}
	// 追加 2K|medium 档，验证 --ar 超宽比例命中 2K 档位价。
	if err := db.Model(&model.UserModel{}).Where("id = ?", "um-atomic").
		Update("price_tiers", `{"1K|medium":100,"2K|medium":300,"2K|high":500}`).Error; err != nil {
		t.Fatalf("设置档位价失败: %v", err)
	}
	svc := newAtomicCreateService(t, db)

	cases := []struct {
		prompt string
		want   float64
	}{
		{"a cat --hd", 5},      // 2K|high = 500 分 = 5 点
		{"a cat --ar 21:9", 3}, // 超宽比例升 2K → 2K|medium = 300 分 = 3 点
		{"a cat", 1},           // 1K|medium = 100 分 = 1 点
		{"a cat --q 0.25", 1},  // 1K|low 未配置，按基础价 100 分 = 1 点
	}
	for _, tc := range cases {
		view, err := svc.EstimateMidjourneyImage(EstimateMidjourneyInput{
			UserID: "u-atomic", UserRole: "user", UserModelID: "um-atomic",
			CredentialID: "cred-atomic", ModelName: "mj_imagine", Prompt: tc.prompt,
		})
		if err != nil {
			t.Fatalf("prompt %q 预估失败: %v", tc.prompt, err)
		}
		if view.Points != tc.want || view.Byok {
			t.Fatalf("prompt %q 预估 = %+v，期望 %v 点", tc.prompt, view, tc.want)
		}
	}

	// 预估不能扣点、不能建任务、不能写消费流水。
	if balance := readBalance(t, db, "u-atomic"); balance != 500 {
		t.Fatalf("预估不应改变余额，实际 %d", balance)
	}
	if rows := consumeRows(t, db, "u-atomic"); rows != 0 {
		t.Fatalf("预估不应产生消费流水，实际 %d 条", rows)
	}
	var jobs int64
	if err := db.Model(&model.GenerationJob{}).Where("user_id = ?", "u-atomic").Count(&jobs).Error; err != nil {
		t.Fatalf("统计任务失败: %v", err)
	}
	if jobs != 0 {
		t.Fatalf("预估不应创建任务，实际 %d 条", jobs)
	}

	// 候选校验与真实计费一致：用户模型不含对应「密钥 + 模型」时拒绝。
	if _, err := svc.EstimateMidjourneyImage(EstimateMidjourneyInput{
		UserID: "u-atomic", UserRole: "user", UserModelID: "um-atomic",
		CredentialID: "cred-atomic", ModelName: "cheap-image", Prompt: "a cat",
	}); !errors.Is(err, ErrUserModelMismatch) {
		t.Fatalf("候选不匹配应返回 ErrUserModelMismatch，实际 %v", err)
	}

	// 管理员不选用户模型（渠道调试）不扣平台点数。
	adminView, err := svc.EstimateMidjourneyImage(EstimateMidjourneyInput{
		UserID: "u-atomic", UserRole: "admin", CredentialID: "cred-atomic", ModelName: "mj_imagine", Prompt: "a cat --hd",
	})
	if err != nil {
		t.Fatalf("管理员预估失败: %v", err)
	}
	if adminView.Points != 0 {
		t.Fatalf("管理员渠道调试不应预估平台点数，实际 %v", adminView.Points)
	}
}
