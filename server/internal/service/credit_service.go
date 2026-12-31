package service

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

var (
	// ErrInsufficientCredit 余额不足，调用方应回 402 并提示充值。
	ErrInsufficientCredit = errors.New("点数不足，请先充值")
	ErrUnknownModel       = errors.New("模型不存在或已停用")
	ErrPricingChanged     = errors.New("模型价格已变化，请确认最新预估后重试，本次未扣点")
)

// CreditService 负责点数扣减与流水记录。
// 扣点必须在代理调用上游之前完成，避免免费调用；失败时按需退回。
type CreditService struct {
	db *gorm.DB
}

func NewCreditService(db *gorm.DB) *CreditService {
	return &CreditService{db: db}
}

// ChargeResult 描述一次扣点结果。
type ChargeResult struct {
	Cost         int64 `json:"cost"`
	BalanceAfter int64 `json:"balanceAfter"`
	// Skipped 为真表示没有实际扣点（免费模型等），调用方无需退款。
	Skipped bool `json:"skipped"`
}

// Balance 读取用户当前余额。直接查用户表，不依赖流水是否为空。
func (s *CreditService) Balance(userID string) (int64, error) {
	var user model.User
	if err := s.db.Select("credit_balance").Where("id = ?", userID).First(&user).Error; err != nil {
		return 0, err
	}
	return user.CreditBalance, nil
}

// ErrUserModelRequired 表示写请求没有带用户模型，不能按平台点数计费。
var ErrUserModelRequired = errors.New("请先选择用户模型，无法计费")
var ErrUserModelUnavailable = errors.New("用户模型不存在或已停用")
var ErrUserModelMismatch = errors.New("请求的渠道模型不在该用户模型候选内")
var ErrModelUnidentifiable = errors.New("无法识别请求的模型，不能按用户模型计费")
var ErrInvalidBillingSeconds = errors.New("计费时长不合法")

// UserModelAllowsCandidate 校验用户模型是否包含指定的「密钥 + 模型」候选，防止拿便宜用户模型调用昂贵渠道模型。
func (s *CreditService) UserModelAllowsCandidate(userModelID, credentialID, modelName string) bool {
	return userModelAllowsCandidateInTx(s.db, userModelID, credentialID, modelName)
}

func userModelAllowsCandidateInTx(tx *gorm.DB, userModelID, credentialID, modelName string, capabilities ...string) bool {
	if userModelID == "" || credentialID == "" || modelName == "" {
		return false
	}
	var rows []struct{ Capabilities string }
	err := tx.Table("user_model_candidates AS umc").
		Joins("JOIN channel_models cm ON cm.id = umc.channel_model_id").
		Joins("JOIN channel_credentials cr ON cr.id = cm.credential_id").
		Joins("JOIN channels c ON c.id = cr.channel_id").
		Joins("JOIN user_models um ON um.id = umc.user_model_id").
		Joins("JOIN user_model_groups g ON g.id = um.group_id").
		Where("umc.user_model_id = ? AND cr.id = ? AND cm.model_name = ?", userModelID, credentialID, modelName).
		Where("cm.enabled = ? AND cr.enabled = ? AND c.enabled = ? AND g.enabled = ?", true, true, true, true).
		Select("cm.capabilities").Scan(&rows).Error
	if err != nil {
		return false
	}
	for _, row := range rows {
		if len(capabilities) == 0 || capabilities[0] == "" {
			return true
		}
		var supported []string
		if json.Unmarshal([]byte(row.Capabilities), &supported) == nil && slices.Contains(supported, capabilities[0]) {
			return true
		}
	}
	return false
}

// UserModelCost 按用户模型算一次调用的点数；按秒计费时乘以实际秒数。
// qualities 是请求里识别到的清晰度候选，按档位价取最高的一档。
func (s *CreditService) UserModelCost(userModelID string, seconds int64, imageContext, videoContext bool, qualities ...string) (int64, string, error) {
	return userModelCostInTx(s.db, userModelID, seconds, imageContext, videoContext, "", "", qualities...)
}

func userModelCostInTx(tx *gorm.DB, userModelID string, seconds int64, imageContext, videoContext bool, midjourneyMode, pricingVersion string, qualities ...string) (int64, string, error) {
	var item model.UserModel
	if err := tx.Model(&model.UserModel{}).
		Joins("JOIN user_model_groups g ON g.id = user_models.group_id").
		Where("user_models.id = ? AND user_models.enabled = ? AND g.enabled = ?", userModelID, true, true).
		First(&item).Error; err != nil {
		return 0, "", ErrUnknownModel
	}
	if pricingVersion != "" && pricingVersion != UserModelPricingVersion(item) {
		return 0, "", ErrPricingChanged
	}
	cost := item.CreditCost
	if imageContext || videoContext {
		for _, quality := range qualities {
			if quality == "mj:enhance" {
				if _, ok := item.PriceTiers[quality]; !ok {
					return 0, "", fmt.Errorf("%w: 草稿增强需先配置独立价格", ErrJobInvalid)
				}
			}
		}
		cost, _ = UserModelUnitPrice(item, qualities, imageContext)
	}
	if item.BillingMode == "per_second" {
		if seconds <= 0 {
			seconds = 1
		}
		if seconds > 3600 || (cost > 0 && cost > (1<<62)/seconds) {
			return 0, "", ErrInvalidBillingSeconds
		}
		cost = cost * seconds
	}
	// Fast 只影响平台点数：先算完整 Relax 价格（含档位/HD/动作/按秒），再乘用户模型的 Fast 倍率。
	if strings.EqualFold(strings.TrimSpace(midjourneyMode), "fast") {
		cost = ApplyMJFastMultiplier(cost, item.MJFastMultiplierBps)
	}
	return cost, item.Name, nil
}

// Charge 从用户余额中扣除 cost 点并写入流水。
//
// 扣减用带条件的 UPDATE 完成，把「余额足够」作为数据库层的过滤条件，
// 因此并发请求不会出现超扣：更新行数为 0 即代表余额不足。
func (s *CreditService) Charge(userID, credentialID, modelName string, cost int64, reason string, requestID string) (ChargeResult, error) {
	if cost <= 0 {
		return ChargeResult{Skipped: true}, nil
	}

	var result ChargeResult
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var err error
		result, err = chargeInTx(tx, userID, credentialID, modelName, cost, reason, requestID)
		return err
	})
	if err != nil {
		return ChargeResult{}, err
	}
	return result, nil
}

// chargeInTx 是 Charge 的事务内实现：调用方自己掌管事务，用于「扣点 + 其它写入」的原子提交。
func chargeInTx(tx *gorm.DB, userID, credentialID, modelName string, cost int64, reason string, requestID string) (ChargeResult, error) {
	if cost <= 0 {
		return ChargeResult{Skipped: true}, nil
	}
	var result ChargeResult
	res := tx.Model(&model.User{}).
		Where("id = ? AND credit_balance >= ?", userID, cost).
		UpdateColumn("credit_balance", gorm.Expr("credit_balance - ?", cost))
	if res.Error != nil {
		return ChargeResult{}, res.Error
	}
	if res.RowsAffected == 0 {
		// 余额不足，或用户不存在。区分一下好让前端给出正确提示。
		var exists int64
		if err := tx.Model(&model.User{}).Where("id = ?", userID).Count(&exists).Error; err != nil {
			return ChargeResult{}, err
		}
		if exists == 0 {
			return ChargeResult{}, errors.New("用户不存在")
		}
		return ChargeResult{}, ErrInsufficientCredit
	}

	var user model.User
	if err := tx.Where("id = ?", userID).First(&user).Error; err != nil {
		return ChargeResult{}, err
	}
	result.BalanceAfter = user.CreditBalance
	result.Cost = cost

	err := tx.Create(&model.CreditTransaction{
		ID:           newID(),
		UserID:       userID,
		Amount:       -cost,
		Type:         model.CreditTypeConsume,
		Reason:       reason,
		BalanceAfter: user.CreditBalance,
		// 这里记的是密钥 ID，方便对账时定位到具体接入点。
		ModelID:   nullableID(credentialID),
		RequestID: nullableID(requestID),
	}).Error
	if err != nil {
		return ChargeResult{}, err
	}
	return result, nil
}

// ChargeForGenerationInput 是一次生成请求的计费线索。
//
// 代理转发和后端生成任务共用这段规则：否则任务系统可以拿便宜的 um 调更贵的渠道模型，
// 或者跳过候选校验白嫖托管密钥。
type ChargeForGenerationInput struct {
	Capability     string
	PricingVersion string
	UserID         string
	Role           string
	CredentialID   string
	ModelName      string
	UserModelID    string
	Seconds        int64
	ImageContext   bool
	VideoContext   bool
	Qualities      []string
	RequestID      string
	BillableWrite  bool
	// MidjourneyMode 仅原生 MJ 的 Fast 模式传 "fast"；其它协议/Relax 为空或 "relax"。
	MidjourneyMode string
	// SkipCharge 仅跳过平台扣点，仍须通过用户模型与候选校验（BYOK）。
	SkipCharge bool
}

// ChargeForGeneration 按用户模型扣点。管理员切到渠道模型调试时允许免费，普通用户必须带有效 um。
// ChargeForGenerationInTx 与 ChargeForGeneration 相同，但把扣点并进调用方的事务。
//
// 创建生成任务要求「扣点」与「任务入队」原子提交：分两次写库时，进程若在两步之间退出，
// 会留下「扣了点、却没有任务」的消费流水——既没有任务可恢复，也没有入口给用户退款。
func (s *CreditService) ChargeForGenerationInTx(tx *gorm.DB, input ChargeForGenerationInput) (ChargeResult, error) {
	return s.chargeForGeneration(tx, input)
}

// ChargeForGeneration 按用户模型扣点。管理员切到渠道模型调试时允许免费，普通用户必须带有效 um。
func (s *CreditService) ChargeForGeneration(input ChargeForGenerationInput) (ChargeResult, error) {
	var result ChargeResult
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var err error
		result, err = s.chargeForGeneration(tx, input)
		return err
	})
	return result, err
}

func (s *CreditService) chargeForGeneration(tx *gorm.DB, input ChargeForGenerationInput) (ChargeResult, error) {
	cost, modelName, skipped, err := s.quoteForGeneration(tx, input)
	if err != nil {
		return ChargeResult{}, err
	}
	if skipped {
		return ChargeResult{Skipped: true}, nil
	}
	input.ModelName = modelName
	// 管理员同样按用户模型扣点，方便测试点数消耗与对账。
	return chargeInTx(tx, input.UserID, input.CredentialID, input.UserModelID, cost, input.ModelName, input.RequestID)
}

// QuoteForGeneration 只校验并计算本次生成预计消耗的点数（内部单位），不扣点；规则与 chargeForGeneration 完全一致。
func (s *CreditService) QuoteForGeneration(input ChargeForGenerationInput) (int64, string, error) {
	cost, modelName, _, err := s.quoteForGeneration(s.db, input)
	return cost, modelName, err
}

// AuthorizeGenerationWrite 只做生成写请求的用户模型/候选授权校验，不扣点。
// 供 BYOK 代理写请求复用：BYOK 免平台扣点，但不免用户模型启用状态与「密钥 + 模型」候选校验；
// 管理员不选用户模型的渠道调试仍按既有规则放行。
func (s *CreditService) AuthorizeGenerationWrite(input ChargeForGenerationInput) error {
	input.BillableWrite = true
	input.SkipCharge = true
	_, _, _, err := s.quoteForGeneration(s.db, input)
	return err
}

// quoteForGeneration 是计费校验与定价的唯一实现：扣点与费用预估都走这里，避免两套规则。
// skipped 表示这次请求不需要平台扣点（BYOK / 无托管密钥 / 管理员渠道调试）。
func (s *CreditService) quoteForGeneration(tx *gorm.DB, input ChargeForGenerationInput) (cost int64, modelName string, skipped bool, err error) {
	// 只有「创建生成任务」的写请求才扣点；轮询、查询类请求不扣。
	if !input.BillableWrite {
		return 0, input.ModelName, true, nil
	}
	// 没有托管密钥的请求不走平台计费，只可能是外部地址直连/调试。
	if input.CredentialID == "" {
		return 0, input.ModelName, true, nil
	}
	if input.UserModelID == "" {
		// 管理员切到「渠道」模式调试时不扣点；普通用户不允许绕过用户模型直接白嫖托管渠道。
		if input.Role == "admin" {
			return 0, input.ModelName, true, nil
		}
		return 0, "", false, ErrUserModelRequired
	}
	version := input.PricingVersion
	if input.SkipCharge {
		version = ""
	}
	cost, displayName, err := userModelCostInTx(tx, input.UserModelID, input.Seconds, input.ImageContext, input.VideoContext, input.MidjourneyMode, version, input.Qualities...)
	if err != nil {
		if errors.Is(err, ErrPricingChanged) {
			return 0, "", false, err
		}
		return 0, "", false, ErrUserModelUnavailable
	}
	// 防止拿便宜的 um 搭配更贵的渠道模型：写请求必须能识别出模型，并校验「密钥 + 模型」候选。
	if input.ModelName == "" {
		return 0, "", false, ErrModelUnidentifiable
	}
	if !userModelAllowsCandidateInTx(tx, input.UserModelID, input.CredentialID, input.ModelName, input.Capability) {
		return 0, "", false, ErrUserModelMismatch
	}
	if displayName != "" {
		modelName = displayName
	} else {
		modelName = input.ModelName
	}
	if input.SkipCharge {
		return 0, modelName, true, nil
	}
	return cost, modelName, false, nil
}

// markChargeSettledSuccess 是事务内版本，供生成任务的终态结算与状态更新放进同一事务。
func markChargeSettledSuccess(db *gorm.DB, userID, requestID string) (bool, error) {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" {
		return false, nil
	}
	res := db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND request_id = ? AND type = ?", userID, requestID, model.CreditTypeConsume).
		Update("settled_success", true)
	return res.RowsAffected > 0, res.Error
}

// RefundByRequestID 按 requestId 幂等退款；返回 (找到消费流水, 本次是否退款, error)。
// 先条件更新 refunded 标记再退余额，重复/并发结算不会重复退款；服务重启后也能从数据库恢复。
func (s *CreditService) RefundByRequestID(userID, requestID, reason string) (bool, bool, error) {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" {
		return false, false, nil
	}
	var found, refunded bool
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var err error
		found, refunded, err = refundByRequestIDInTx(tx, userID, requestID, reason)
		return err
	})
	return found, refunded, err
}

// refundByRequestIDInTx 在调用方给定的事务里退款，供终态结算与状态更新原子化。
func refundByRequestIDInTx(tx *gorm.DB, userID, requestID, reason string) (bool, bool, error) {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" {
		return false, false, nil
	}
	var found, refunded bool
	err := func() error {
		var charge model.CreditTransaction
		err := tx.Where("user_id = ? AND request_id = ? AND type = ?", userID, requestID, model.CreditTypeConsume).First(&charge).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		cost := -charge.Amount
		if cost <= 0 {
			return nil
		}
		res := tx.Model(&model.CreditTransaction{}).
			Where("id = ? AND refunded = ? AND settled_success = ?", charge.ID, false, false).
			Update("refunded", true)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return nil
		}
		if err := tx.Model(&model.User{}).
			Where("id = ?", userID).
			UpdateColumn("credit_balance", gorm.Expr("credit_balance + ?", cost)).Error; err != nil {
			return err
		}
		var user model.User
		if err := tx.Where("id = ?", userID).First(&user).Error; err != nil {
			return err
		}
		if err := tx.Create(&model.CreditTransaction{
			ID:           newID(),
			UserID:       userID,
			Amount:       cost,
			Type:         model.CreditTypeRefund,
			Reason:       reason,
			BalanceAfter: user.CreditBalance,
		}).Error; err != nil {
			return err
		}
		refunded = true
		return nil
	}()
	return found, refunded, err
}

// Refund 在一次失败的生成后退回已扣的点数。
// 流水记为 refund，便于用户自查与管理员对账。
func (s *CreditService) Refund(userID string, cost int64, reason string) error {
	if cost <= 0 {
		return nil
	}
	return s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&model.User{}).
			Where("id = ?", userID).
			UpdateColumn("credit_balance", gorm.Expr("credit_balance + ?", cost)).Error; err != nil {
			return err
		}

		var user model.User
		if err := tx.Where("id = ?", userID).First(&user).Error; err != nil {
			return err
		}
		return tx.Create(&model.CreditTransaction{
			ID:           newID(),
			UserID:       userID,
			Amount:       cost,
			Type:         model.CreditTypeRefund,
			Reason:       reason,
			BalanceAfter: user.CreditBalance,
		}).Error
	})
}

// Adjust 由管理员调整余额，amount 可正可负，调整后余额不允许为负。
func (s *CreditService) Adjust(userID string, amount int64, reason string, operatorID string) (int64, error) {
	if amount == 0 {
		return 0, errors.New("调整点数不能为 0")
	}

	var balance int64
	err := s.db.Transaction(func(tx *gorm.DB) error {
		query := tx.Model(&model.User{}).Where("id = ?", userID)
		if amount < 0 {
			// 扣减时额外要求余额足够，避免调成负数。
			query = query.Where("credit_balance + ? >= 0", amount)
		}
		res := query.UpdateColumn("credit_balance", gorm.Expr("credit_balance + ?", amount))
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return ErrInsufficientCredit
		}

		var user model.User
		if err := tx.Where("id = ?", userID).First(&user).Error; err != nil {
			return err
		}
		balance = user.CreditBalance

		return tx.Create(&model.CreditTransaction{
			ID:             newID(),
			UserID:         userID,
			Amount:         amount,
			Type:           model.CreditTypeAdminAdjust,
			Reason:         reason,
			BalanceAfter:   user.CreditBalance,
			OperatorUserID: nullableID(operatorID),
		}).Error
	})
	return balance, err
}

// TransactionView 是下发给用户的流水记录。
type TransactionView struct {
	ID           string  `json:"id"`
	UserID       string  `json:"userId,omitempty"`
	Username     string  `json:"username,omitempty"`
	DisplayName  string  `json:"displayName,omitempty"`
	Amount       float64 `json:"amount"`
	Type         string  `json:"type"`
	Reason       string  `json:"reason"`
	BalanceAfter float64 `json:"balanceAfter"`
	ModelID      string  `json:"modelId,omitempty"`
	Refunded     bool    `json:"refunded"`
	CreatedAt    string  `json:"createdAt"`
}

// HistoryFilter 是点数流水的筛选条件。
type HistoryFilter struct {
	UserID   string
	Username string
	Type     string
	Keyword  string
	Start    *time.Time
	End      *time.Time
	Page     int
	PageSize int
}

// HistoryResult 是分页后的点数流水。
type HistoryResult struct {
	Transactions []TransactionView
	Total        int64
}

// History 返回用户的点数流水，最新的在前。保留旧调用方式给管理员用户详情页。
func (s *CreditService) History(userID string, limit int) ([]TransactionView, error) {
	result, err := s.HistoryFiltered(HistoryFilter{UserID: userID, Page: 1, PageSize: limit})
	return result.Transactions, err
}

// HistoryFiltered 按用户、用户名、类型、关键词和时间范围筛选流水。
func (s *CreditService) HistoryFiltered(filter HistoryFilter) (HistoryResult, error) {
	page := filter.Page
	if page <= 0 {
		page = 1
	}
	pageSize := filter.PageSize
	if pageSize <= 0 {
		pageSize = 20
	}
	if pageSize > 100 {
		pageSize = 100
	}
	query := s.db.Model(&model.CreditTransaction{}).
		Joins("LEFT JOIN app_users u ON u.id = credit_transactions.user_id")
	if userID := strings.TrimSpace(filter.UserID); userID != "" {
		query = query.Where("credit_transactions.user_id = ?", userID)
	}
	if username := strings.TrimSpace(filter.Username); username != "" {
		like := "%" + username + "%"
		query = query.Where("u.username ILIKE ? OR u.display_name ILIKE ?", like, like)
	}
	if kind := strings.TrimSpace(filter.Type); kind != "" {
		query = query.Where("credit_transactions.type = ?", kind)
	}
	if keyword := strings.TrimSpace(filter.Keyword); keyword != "" {
		like := "%" + keyword + "%"
		query = query.Where("credit_transactions.reason ILIKE ? OR credit_transactions.model_id ILIKE ? OR u.username ILIKE ? OR u.display_name ILIKE ?", like, like, like, like)
	}
	if filter.Start != nil {
		query = query.Where("credit_transactions.created_at >= ?", *filter.Start)
	}
	if filter.End != nil {
		query = query.Where("credit_transactions.created_at < ?", *filter.End)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return HistoryResult{}, err
	}
	var rows []model.CreditTransaction
	if err := query.Select("credit_transactions.*").Order("credit_transactions.created_at DESC NULLS LAST").Offset((page - 1) * pageSize).Limit(pageSize).Find(&rows).Error; err != nil {
		return HistoryResult{}, err
	}
	userIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		userIDs = append(userIDs, row.UserID)
	}
	names := map[string]model.User{}
	if len(userIDs) > 0 {
		var users []model.User
		if err := s.db.Select("id, username, display_name").Where("id IN ?", userIDs).Find(&users).Error; err != nil {
			return HistoryResult{}, err
		}
		for _, user := range users {
			names[user.ID] = user
		}
	}
	views := make([]TransactionView, 0, len(rows))
	for _, row := range rows {
		view := TransactionView{
			ID:           row.ID,
			UserID:       row.UserID,
			Amount:       CentsToCredits(row.Amount),
			Type:         row.Type,
			Reason:       row.Reason,
			BalanceAfter: CentsToCredits(row.BalanceAfter),
			Refunded:     row.Refunded,
			CreatedAt:    formatTime(row.CreatedAt),
		}
		if user, ok := names[row.UserID]; ok {
			view.Username = user.Username
			view.DisplayName = user.DisplayName
		}
		if row.ModelID != nil {
			view.ModelID = *row.ModelID
		}
		views = append(views, view)
	}
	return HistoryResult{Transactions: views, Total: total}, nil
}
func nullableID(value string) *string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}
