package service

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/infinite-canvas/server/internal/model"
)

var (
	ErrRedeemCodeNotFound = errors.New("兑换码不存在")
	ErrRedeemCodeUsed     = errors.New("兑换码已被使用")
	ErrRedeemCodeRevoked  = errors.New("兑换码已作废")
	ErrRedeemCodeExpired  = errors.New("兑换码已过期")
	ErrRedeemCodeTaken    = errors.New("该兑换码已被占用，请重试")
)

// 兑换码字符集：去掉容易看错的 0/O、1/I/L，避免用户抄错。
const redeemAlphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"

// 兑换码长度（不含分隔符），12 位在 31 字符集下约有 59 bit 熵。
const redeemCodeLength = 12

type RedeemService struct {
	db     *gorm.DB
	credit *CreditService
}

// redeemSettingsKey 是 shared_configs 里存兑换码购买地址的键。
const redeemSettingsKey = "redeem"

// RedeemSettings 是用户端「获取兑换码」按钮跳转的网站地址。
type RedeemSettings struct {
	PurchaseURL string `json:"purchaseUrl"`
}

func NewRedeemService(db *gorm.DB, credit *CreditService) *RedeemService {
	return &RedeemService{db: db, credit: credit}
}

// ReadSettings 读取兑换码购买地址；未配置时返回空字符串。
func (s *RedeemService) ReadSettings() (RedeemSettings, error) {
	var raw string
	if err := s.db.Raw(`SELECT config_json::text FROM shared_configs WHERE config_key = ? LIMIT 1`, redeemSettingsKey).Scan(&raw).Error; err != nil {
		return RedeemSettings{}, err
	}
	var settings RedeemSettings
	if strings.TrimSpace(raw) != "" && raw != "null" {
		_ = json.Unmarshal([]byte(raw), &settings)
	}
	return settings, nil
}

// WriteSettings 保存兑换码购买地址，留空表示不展示「获取兑换码」入口。
func (s *RedeemService) WriteSettings(settings RedeemSettings) (RedeemSettings, error) {
	purchaseURL := strings.TrimSpace(settings.PurchaseURL)
	if purchaseURL != "" && !strings.HasPrefix(purchaseURL, "http://") && !strings.HasPrefix(purchaseURL, "https://") {
		return RedeemSettings{}, errors.New("网站地址必须以 http:// 或 https:// 开头")
	}
	payload, err := json.Marshal(RedeemSettings{PurchaseURL: purchaseURL})
	if err != nil {
		return RedeemSettings{}, err
	}
	if err := s.db.Exec(
		`INSERT INTO shared_configs (config_key, config_json, webdav_json, updated_at)
		 VALUES (?, ?::jsonb, '{}'::jsonb, NOW())
		 ON CONFLICT (config_key) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
		redeemSettingsKey, string(payload),
	).Error; err != nil {
		return RedeemSettings{}, err
	}
	return RedeemSettings{PurchaseURL: purchaseURL}, nil
}

// GenerateInput 是批量生成兑换码的入参。
type GenerateInput struct {
	Count     int
	Credits   float64
	Note      string
	ExpiresAt *time.Time
	CreatedBy string
}

// Generate 批量生成兑换码。同一批用同一个 batch_id，方便按批次作废。
func (s *RedeemService) Generate(input GenerateInput) ([]model.RedeemCode, error) {
	if input.Count < 1 || input.Count > 500 {
		return nil, errors.New("单次生成数量需在 1 到 500 之间")
	}
	creditsCents, err := CreditsToCents(input.Credits)
	if err != nil {
		return nil, err
	}
	if creditsCents <= 0 {
		return nil, errors.New("每张兑换码的点数必须大于 0")
	}
	batchID := newID()
	codes := make([]model.RedeemCode, 0, input.Count)
	for i := 0; i < input.Count; i++ {
		code, err := s.createOne(batchID, input, creditsCents)
		if err != nil {
			return nil, err
		}
		codes = append(codes, code)
	}
	return codes, nil
}

// createOne 生成一张码并写入；极小概率碰撞时重试几次。
func (s *RedeemService) createOne(batchID string, input GenerateInput, creditsCents int64) (model.RedeemCode, error) {
	for attempt := 0; attempt < 5; attempt++ {
		code, err := randomRedeemCode()
		if err != nil {
			return model.RedeemCode{}, err
		}
		createdBy := input.CreatedBy
		item := model.RedeemCode{
			ID:        newID(),
			Code:      code,
			Credits:   creditsCents,
			Status:    model.RedeemStatusUnused,
			BatchID:   batchID,
			Note:      strings.TrimSpace(input.Note),
			CreatedBy: &createdBy,
			ExpiresAt: input.ExpiresAt,
		}
		// 唯一约束冲突时换一个码重试，不把数据库错误抛给调用方。
		if err := s.db.Create(&item).Error; err != nil {
			if isDuplicateKey(err) {
				continue
			}
			return model.RedeemCode{}, err
		}
		return item, nil
	}
	return model.RedeemCode{}, ErrRedeemCodeTaken
}

// RedeemResult 是兑换成功的返回，含本次到账与兑换后余额。
type RedeemResult struct {
	Credits      float64 `json:"credits"`
	BalanceAfter float64 `json:"balanceAfter"`
}

// Redeem 把兑换码兑换成点数。
//
// 整个流程在一个事务里完成：
//  1. 用带条件的 UPDATE 把码从 unused 改成 used，更新行数为 0 就说明码不可用；
//  2. 给账户加点数并写一条 redeem 流水。
//
// 第 1 步的条件更新是并发安全的：同一个码被两个请求同时兑换时，
// 只有一个能把 status 从 unused 改走，另一个会在这一步失败。
func (s *RedeemService) Redeem(userID, rawCode string) (*RedeemResult, error) {
	code := normalizeRedeemCode(rawCode)
	if code == "" {
		return nil, ErrRedeemCodeNotFound
	}

	var result RedeemResult
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var item model.RedeemCode
		if err := tx.Where("code = ?", code).First(&item).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrRedeemCodeNotFound
			}
			return err
		}

		// 先给出具体原因，再做占位更新；顺序不影响并发安全，
		// 真正的互斥由下面的条件 UPDATE 保证。
		switch item.Status {
		case model.RedeemStatusUsed:
			return ErrRedeemCodeUsed
		case model.RedeemStatusRevoked:
			return ErrRedeemCodeRevoked
		}
		if item.ExpiresAt != nil && item.ExpiresAt.Before(time.Now()) {
			return ErrRedeemCodeExpired
		}

		now := time.Now()
		update := tx.Model(&model.RedeemCode{}).
			Where("id = ? AND status = ?", item.ID, model.RedeemStatusUnused).
			Updates(map[string]any{
				"status":     model.RedeemStatusUsed,
				"used_by":    userID,
				"used_at":    now,
				"updated_at": now,
			})
		if update.Error != nil {
			return update.Error
		}
		if update.RowsAffected == 0 {
			// 并发下另一个请求刚刚用掉了这张码。
			return ErrRedeemCodeUsed
		}

		// 直接加到余额上：兑换码是外部凭证，不受「余额充足」条件限制。
		if err := tx.Exec(
			`UPDATE app_users SET credit_balance = credit_balance + ? WHERE id = ?`,
			item.Credits, userID,
		).Error; err != nil {
			return err
		}

		var balance int64
		if err := tx.Raw(`SELECT credit_balance FROM app_users WHERE id = ?`, userID).Scan(&balance).Error; err != nil {
			return err
		}

		reason := fmt.Sprintf("兑换码 %s", maskRedeemCode(item.Code))
		if item.Note != "" {
			reason = item.Note
		}
		transaction := model.CreditTransaction{
			ID:           newID(),
			UserID:       userID,
			Amount:       item.Credits,
			Type:         model.CreditTypeRedeem,
			Reason:       reason,
			BalanceAfter: balance,
		}
		if err := tx.Create(&transaction).Error; err != nil {
			return err
		}

		result = RedeemResult{Credits: CentsToCredits(item.Credits), BalanceAfter: CentsToCredits(balance)}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &result, nil
}

// RedeemListInput 是管理端列表的筛选条件。
type RedeemListInput struct {
	Status   string
	BatchID  string
	Keyword  string
	Page     int
	PageSize int
}

// RedeemCodeView 是下发给管理端的兑换码，点数已换算成小数。
type RedeemCodeView struct {
	ID        string     `json:"id"`
	Code      string     `json:"code"`
	Credits   float64    `json:"credits"`
	Status    string     `json:"status"`
	BatchID   string     `json:"batchId"`
	Note      string     `json:"note"`
	CreatedBy *string    `json:"createdBy"`
	UsedBy    *string    `json:"usedBy"`
	UsedAt    *time.Time `json:"usedAt"`
	ExpiresAt *time.Time `json:"expiresAt"`
	CreatedAt time.Time  `json:"createdAt"`
	UpdatedAt time.Time  `json:"updatedAt"`
}

// RedeemListResult 附带统计，方便管理员一眼看到还剩多少可用额度。
type RedeemListResult struct {
	Items       []RedeemCodeView `json:"items"`
	Total       int64            `json:"total"`
	UnusedCount int64            `json:"unusedCount"`
	UnusedTotal float64          `json:"unusedTotal"`
}

func (s *RedeemService) List(input RedeemListInput) (*RedeemListResult, error) {
	page := input.Page
	if page < 1 {
		page = 1
	}
	pageSize := input.PageSize
	if pageSize < 1 || pageSize > 200 {
		pageSize = 20
	}

	base := func() *gorm.DB {
		return s.db.Model(&model.RedeemCode{})
	}
	// 批次/关键词筛选；统计「未使用」时也复用这两项，但不跟随状态筛选。
	applySearch := func(tx *gorm.DB) *gorm.DB {
		if input.BatchID != "" {
			tx = tx.Where("batch_id = ?", input.BatchID)
		}
		if strings.TrimSpace(input.Keyword) != "" {
			like := "%" + strings.TrimSpace(input.Keyword) + "%"
			tx = tx.Where("(code ILIKE ? OR note ILIKE ?)", like, like)
		}
		return tx
	}
	applyFilters := func(tx *gorm.DB) *gorm.DB {
		if input.Status == model.RedeemStatusUnused || input.Status == model.RedeemStatusUsed || input.Status == model.RedeemStatusRevoked {
			tx = tx.Where("status = ?", input.Status)
		}
		return applySearch(tx)
	}

	var total int64
	if err := applyFilters(base()).Count(&total).Error; err != nil {
		return nil, err
	}

	var items []model.RedeemCode
	if err := applyFilters(base()).Order("created_at DESC").
		Limit(pageSize).Offset((page - 1) * pageSize).Find(&items).Error; err != nil {
		return nil, err
	}

	type aggregate struct {
		Count int64
		Total int64
	}
	var summary aggregate
	// 「未使用」统计必须只算 unused，否则列表全是已使用时也会显示还有额度。
	if err := applySearch(base()).Where("status = ?", model.RedeemStatusUnused).
		Select("COUNT(*) AS count, COALESCE(SUM(credits), 0) AS total").
		Scan(&summary).Error; err != nil {
		return nil, err
	}

	views := make([]RedeemCodeView, 0, len(items))
	for _, item := range items {
		views = append(views, RedeemCodeView{
			ID: item.ID, Code: item.Code, Credits: CentsToCredits(item.Credits), Status: item.Status,
			BatchID: item.BatchID, Note: item.Note, CreatedBy: item.CreatedBy, UsedBy: item.UsedBy,
			UsedAt: item.UsedAt, ExpiresAt: item.ExpiresAt, CreatedAt: item.CreatedAt, UpdatedAt: item.UpdatedAt,
		})
	}
	return &RedeemListResult{Items: views, Total: total, UnusedCount: summary.Count, UnusedTotal: CentsToCredits(summary.Total)}, nil
}

// Revoke 作废兑换码。已用掉的码不需要作废，直接返回 0 表示没改动。
func (s *RedeemService) Revoke(ids []string) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	now := time.Now()
	result := s.db.Model(&model.RedeemCode{}).
		Where("id IN ? AND status = ?", ids, model.RedeemStatusUnused).
		Updates(map[string]any{"status": model.RedeemStatusRevoked, "updated_at": now})
	if result.Error != nil {
		return 0, result.Error
	}
	return int(result.RowsAffected), nil
}

// randomRedeemCode 生成形如 ABCD-EFGH-JKMN 的兑换码。
func randomRedeemCode() (string, error) {
	buf := make([]byte, redeemCodeLength)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	chars := make([]byte, redeemCodeLength)
	for i, b := range buf {
		chars[i] = redeemAlphabet[int(b)%len(redeemAlphabet)]
	}
	// 每 4 位加一个分隔符，方便口头传达和手输。
	return string(chars[0:4]) + "-" + string(chars[4:8]) + "-" + string(chars[8:12]), nil
}

// normalizeRedeemCode 去掉空格与分隔符、统一大写，容忍用户手输时的各种写法。
func normalizeRedeemCode(raw string) string {
	cleaned := strings.ToUpper(strings.TrimSpace(raw))
	cleaned = strings.ReplaceAll(cleaned, " ", "")
	cleaned = strings.ReplaceAll(cleaned, "-", "")
	cleaned = strings.ReplaceAll(cleaned, "_", "")
	if len(cleaned) != redeemCodeLength {
		return ""
	}
	for _, r := range cleaned {
		if !strings.ContainsRune(redeemAlphabet, r) {
			return ""
		}
	}
	return cleaned[0:4] + "-" + cleaned[4:8] + "-" + cleaned[8:12]
}

// maskRedeemCode 在流水里只露出末四位，避免完整码出现在用户可见的列表里。
func maskRedeemCode(code string) string {
	if len(code) < 4 {
		return code
	}
	return "****-****-" + code[len(code)-4:]
}

func isDuplicateKey(err error) bool {
	if err == nil {
		return false
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "duplicate key") || strings.Contains(message, "unique constraint")
}
