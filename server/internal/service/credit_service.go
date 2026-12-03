package service

import (
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

var (
	// ErrInsufficientCredit 余额不足，调用方应回 402 并提示充值。
	ErrInsufficientCredit = errors.New("点数不足，请先充值")
	ErrUnknownModel       = errors.New("模型不存在或已停用")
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
	if userModelID == "" || credentialID == "" || modelName == "" {
		return false
	}
	var count int64
	err := s.db.Table("user_model_candidates AS umc").
		Joins("JOIN channel_models cm ON cm.id = umc.channel_model_id").
		Joins("JOIN channel_credentials cr ON cr.id = cm.credential_id").
		Joins("JOIN channels c ON c.id = cr.channel_id").
		Joins("JOIN user_models um ON um.id = umc.user_model_id").
		Joins("JOIN user_model_groups g ON g.id = um.group_id").
		Where("umc.user_model_id = ? AND cr.id = ? AND cm.model_name = ?", userModelID, credentialID, modelName).
		Where("cm.enabled = ? AND cr.enabled = ? AND c.enabled = ? AND g.enabled = ?", true, true, true, true).
		Count(&count).Error
	return err == nil && count > 0
}

// UserModelCost 按用户模型算一次调用的点数；按秒计费时乘以实际秒数。
// qualities 是请求里识别到的清晰度候选，按档位价取最高的一档。
func (s *CreditService) UserModelCost(userModelID string, seconds int64, imageContext bool, qualities ...string) (int64, string, error) {
	var item model.UserModel
	if err := s.db.Model(&model.UserModel{}).
		Joins("JOIN user_model_groups g ON g.id = user_models.group_id").
		Where("user_models.id = ? AND user_models.enabled = ? AND g.enabled = ?", userModelID, true, true).
		First(&item).Error; err != nil {
		return 0, "", ErrUnknownModel
	}
	cost, _ := UserModelUnitPrice(item, qualities, imageContext)
	if item.BillingMode == "per_second" {
		if seconds <= 0 {
			seconds = 1
		}
		if seconds > 3600 || (cost > 0 && cost > (1<<62)/seconds) {
			return 0, "", ErrInvalidBillingSeconds
		}
		cost = cost * seconds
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
		res := tx.Model(&model.User{}).
			Where("id = ? AND credit_balance >= ?", userID, cost).
			UpdateColumn("credit_balance", gorm.Expr("credit_balance - ?", cost))
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			// 余额不足，或用户不存在。区分一下好让前端给出正确提示。
			var exists int64
			if err := tx.Model(&model.User{}).Where("id = ?", userID).Count(&exists).Error; err != nil {
				return err
			}
			if exists == 0 {
				return errors.New("用户不存在")
			}
			return ErrInsufficientCredit
		}

		var user model.User
		if err := tx.Where("id = ?", userID).First(&user).Error; err != nil {
			return err
		}
		result.BalanceAfter = user.CreditBalance
		result.Cost = cost

		return tx.Create(&model.CreditTransaction{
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
	})
	if err != nil {
		return ChargeResult{}, err
	}
	return result, nil
}

// ChargeRequestExists 判断某个 requestId 是否已经产生过消费流水。
func (s *CreditService) ChargeRequestExists(userID, requestID string) (bool, error) {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" {
		return false, nil
	}
	var count int64
	err := s.db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND request_id = ? AND type = ?", userID, requestID, model.CreditTypeConsume).
		Count(&count).Error
	return count > 0, err
}

// MarkChargeSettledSuccess 把一次消费永久标记为「成功结算」。
// 成功标记后，同一 requestId 再提交 failed 也不会退款，避免成功生成后主动套现。
func (s *CreditService) MarkChargeSettledSuccess(userID, requestID string) (bool, error) {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" {
		return false, nil
	}
	res := s.db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND request_id = ? AND type = ?", userID, requestID, model.CreditTypeConsume).
		Update("settled_success", true)
	return res.RowsAffected > 0, res.Error
}

// SaveChargeTask 记录创建响应里的上游任务 ID 和轮询地址，供失败结算时服务端自行核实。
func (s *CreditService) SaveChargeTask(userID, requestID, taskID, pollURL, pollPath, modelName string) error {
	requestID = strings.TrimSpace(requestID)
	taskID = strings.TrimSpace(taskID)
	pollURL = strings.TrimSpace(pollURL)
	if requestID == "" || taskID == "" || pollURL == "" {
		return nil
	}
	return s.db.Model(&model.CreditTransaction{}).
		Where("user_id = ? AND request_id = ? AND type = ?", userID, requestID, model.CreditTypeConsume).
		Updates(map[string]any{"upstream_task_id": taskID, "upstream_poll_url": pollURL, "upstream_poll_path": strings.TrimSpace(pollPath), "upstream_model": strings.TrimSpace(modelName)}).Error
}

// ChargeTask 返回消费流水记录的上游任务信息。
func (s *CreditService) ChargeTask(userID, requestID string) (taskID, pollURL, pollPath, modelName, credentialID string, found bool, err error) {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" {
		return "", "", "", "", "", false, nil
	}
	var charge model.CreditTransaction
	err = s.db.Where("user_id = ? AND request_id = ? AND type = ?", userID, requestID, model.CreditTypeConsume).First(&charge).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", "", "", "", "", false, nil
	}
	if err != nil {
		return "", "", "", "", "", false, err
	}
	taskID = ""
	if charge.UpstreamTaskID != nil {
		taskID = *charge.UpstreamTaskID
	}
	pollURL = ""
	if charge.UpstreamPollURL != nil {
		pollURL = *charge.UpstreamPollURL
	}
	pollPath = ""
	if charge.UpstreamPollPath != nil {
		pollPath = *charge.UpstreamPollPath
	}
	modelName = ""
	if charge.UpstreamModel != nil {
		modelName = *charge.UpstreamModel
	}
	credentialID = ""
	if charge.ModelID != nil {
		credentialID = *charge.ModelID
	}
	return taskID, pollURL, pollPath, modelName, credentialID, true, nil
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
	})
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
