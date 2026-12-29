package service

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"

	"github.com/isologue/fcwx/server/internal/model"
)

// 版本只由计价字段决定，不持久化、不接受客户端单价；金额仍由扣点事务计算。
func UserModelPricingVersion(item model.UserModel) string {
	data, _ := json.Marshal([]any{item.CreditCost, item.BillingMode, item.PriceTiers, item.DefaultQuality, item.MJFastMultiplierBps})
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

type UserModelPricingView struct {
	CreditCost       float64            `json:"creditCost"`
	BillingMode      string             `json:"billingMode"`
	PriceTiers       map[string]float64 `json:"priceTiers"`
	DefaultQuality   string             `json:"defaultQuality"`
	MJFastMultiplier float64            `json:"mjFastMultiplier"`
	PricingVersion   string             `json:"pricingVersion"`
}

func userModelPricingView(item model.UserModel) *UserModelPricingView {
	return &UserModelPricingView{
		CreditCost: CentsToCredits(item.CreditCost), BillingMode: item.BillingMode,
		PriceTiers: PriceTiersToCredits(item.PriceTiers), DefaultQuality: item.DefaultQuality,
		MJFastMultiplier: MJFastMultiplierValue(item.MJFastMultiplierBps), PricingVersion: UserModelPricingVersion(item),
	}
}
