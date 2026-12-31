package service

import (
	"errors"
	"fmt"
	"strings"
)

// EstimateMidjourneyInput 是 Midjourney II 文生图费用预估的入参。
// 只支持文生图（imagine）；动作任务沿用源任务档位，不在预估范围内。
type EstimateMidjourneyInput struct {
	PricingVersion string
	UserID         string
	UserRole       string
	UserModelID    string
	CredentialID   string
	ModelName      string
	Prompt         string
	MidjourneyMode string
}

// GenerationEstimateView 是一次图片生成的预估结果。
// Points 是平台点数（按次/档位价，与真实扣费同一套规则）；Byok=true 时使用用户自己的 MOAI 余额，平台点数为 0。
type GenerationEstimateView struct {
	Points float64 `json:"points"`
	Byok   bool    `json:"byok"`
	Model  string  `json:"model"`
}

// EstimateMidjourneyImage 预估一次 Midjourney II 文生图的平台点数：不扣点、不建任务。
// 档位与 Create 一样从提示词的 --ar/--hd/--q 推导，候选校验与用户模型档位价复用 CreditService 的计费实现，
// 避免前端再维护一套 MJ 计价规则。
func (s *GenerationJobService) EstimateMidjourneyImage(input EstimateMidjourneyInput) (*GenerationEstimateView, error) {
	if strings.TrimSpace(input.UserID) == "" {
		return nil, errors.New("请先登录")
	}
	credentialID := strings.TrimSpace(input.CredentialID)
	modelName := strings.TrimSpace(input.ModelName)
	userModelID := strings.TrimSpace(input.UserModelID)
	if credentialID == "" || modelName == "" {
		return nil, fmt.Errorf("%w: 请选择可用模型", ErrJobInvalid)
	}
	requestedMode, modeErr := normalizeRequestedMidjourneyMode(input.MidjourneyMode)
	if modeErr != nil {
		return nil, modeErr
	}
	nativeMidjourney := false
	if format, formatErr := s.proxy.CredentialAPIFormat(credentialID); formatErr == nil && IsMidjourneyNativeFormat(format) {
		nativeMidjourney = true
	}
	if requestedMode == "fast" && !nativeMidjourney {
		return nil, fmt.Errorf("%w: 仅 Midjourney 原生协议支持 Fast 模式", ErrJobInvalid)
	}
	if userModelID == "" {
		if input.UserRole == "admin" {
			return &GenerationEstimateView{Points: 0, Model: modelName}, nil
		}
		return nil, ErrUserModelRequired
	}
	qualities := MidjourneyBillingCandidates(input.Prompt)
	if nativeMidjourney {
		prompt, err := validateNativeMJPrompt(stripNativeMidjourneySpeedFlags(input.Prompt))
		if err != nil {
			return nil, err
		}
		qualities = MidjourneyNativeBillingCandidates(prompt)
	}
	cost, pricedModel, err := s.credits.QuoteForGeneration(ChargeForGenerationInput{
		PricingVersion: input.PricingVersion,
		Capability:     "image",
		UserID:         input.UserID,
		Role:           input.UserRole,
		CredentialID:   credentialID,
		ModelName:      modelName,
		UserModelID:    userModelID,
		Seconds:        1,
		ImageContext:   true,
		Qualities:      qualities,
		BillableWrite:  true,
		MidjourneyMode: requestedMode,
	})
	if err != nil {
		return nil, err
	}
	// 先通过用户模型与候选校验，BYOK 只能豁免平台点数，不能跳过授权。
	// BYOK：与 Create 的 Plan 判定一致；命中时用用户自己的 MOAI 余额，平台点数为 0。
	if s.wallet != nil {
		if _, applicable, planErr := s.wallet.Plan(input.UserID, credentialID, modelName); applicable {
			if planErr != nil {
				return nil, planErr
			}
			return &GenerationEstimateView{Points: 0, Byok: true, Model: modelName}, nil
		} else if planErr != nil {
			return nil, planErr
		}
	}
	if pricedModel != "" {
		modelName = pricedModel
	}
	return &GenerationEstimateView{Points: CentsToCredits(cost), Model: modelName}, nil
}
