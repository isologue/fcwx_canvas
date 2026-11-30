package service

import (
	"errors"
	"math"
)

// CreditsScale 是点数的内部最小单位：数据库统一存「0.01 点」的整数，避免浮点扣费误差。
const CreditsScale int64 = 100

var ErrInvalidCreditAmount = errors.New("点数格式不正确")

// CreditsToCents 把后台/用户输入的点数（最多两位小数）转成内部整数单位。
func CreditsToCents(value float64) (int64, error) {
	if math.IsNaN(value) || math.IsInf(value, 0) || math.Abs(value) > 1e12 {
		return 0, ErrInvalidCreditAmount
	}
	cents := math.Round(value * float64(CreditsScale))
	if cents == 0 {
		return 0, nil
	}
	return int64(cents), nil
}

// CentsToCredits 把内部整数单位转回点数，供接口下发前端。
func CentsToCredits(cents int64) float64 {
	return float64(cents) / float64(CreditsScale)
}
