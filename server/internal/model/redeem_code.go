package model

import "time"

// 兑换码状态。作废后即使没人用过也不能再兑换。
const (
	RedeemStatusUnused  = "unused"
	RedeemStatusUsed    = "used"
	RedeemStatusRevoked = "revoked"
)

// RedeemCode 是管理员批量生成、用户手动兑换的点数卡。
//
// code 存明文而不是哈希：管理员需要在后台把码交给用户，自己也必须能回看；
// 码本身带随机性且一次性使用，泄露风险由有效期与作废操作兜底。
type RedeemCode struct {
	ID        string     `gorm:"column:id;primaryKey;type:text" json:"id"`
	Code      string     `gorm:"column:code;type:text;not null;uniqueIndex" json:"code"`
	Credits   int64      `gorm:"column:credits;type:bigint;not null" json:"credits"`
	Status    string     `gorm:"column:status;type:text;not null;default:'unused'" json:"status"`
	BatchID   string     `gorm:"column:batch_id;type:text;not null;default:'';index" json:"batchId"`
	Note      string     `gorm:"column:note;type:text;not null;default:''" json:"note"`
	CreatedBy *string    `gorm:"column:created_by;type:text" json:"createdBy"`
	UsedBy    *string    `gorm:"column:used_by;type:text" json:"usedBy"`
	UsedAt    *time.Time `gorm:"column:used_at" json:"usedAt"`
	ExpiresAt *time.Time `gorm:"column:expires_at" json:"expiresAt"`
	CreatedAt time.Time  `gorm:"column:created_at;not null;default:now()" json:"createdAt"`
	UpdatedAt time.Time  `gorm:"column:updated_at;not null;default:now()" json:"updatedAt"`
}

func (RedeemCode) TableName() string { return "redeem_codes" }
