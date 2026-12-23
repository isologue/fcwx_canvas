package service

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/isologue/fcwx/server/internal/model"
)

var (
	// ErrIdempotencyConflict 表示同一个 submitId 被用于不同请求内容；不能复用旧任务。
	ErrIdempotencyConflict = errors.New("提交标识已被用于其他请求，请重新发起")
	// ErrIdempotencyExpired 表示原提交已超过保留期或任务已清理；不能把旧 submitId 当新提交。
	ErrIdempotencyExpired = errors.New("原提交已过期，请重新发起")
	// ErrIdempotencyNotFound 表示按 submitId 查不到提交记录。
	ErrIdempotencyNotFound = errors.New("未找到该提交记录")
	// ErrIdempotencyInProgress 表示事务冲突后暂时还没读到幂等记录，需要客户端稍后核对。
	ErrIdempotencyInProgress = errors.New("提交正在处理中，请稍后核对")
)

const maxSubmitIDLength = 128

var errIdempotencyAlreadyExists = errors.New("idempotency record already exists")

// submitID 的格式是 <unixMilli base36>-<random>；每个任务可以有 ":index" 后缀。
// 时间戳放在第一位，服务端即使找不到幂等记录也能拒绝过期的旧提交。
func submitIDIssuedAt(submitID string) (time.Time, bool) {
	text := strings.TrimSpace(submitID)
	if text == "" || len(text) > maxSubmitIDLength {
		return time.Time{}, false
	}
	first := text
	if index := strings.IndexAny(first, "-:"); index >= 0 {
		first = first[:index]
	}
	// Unix 毫秒的 base36 在 2020-2100 年之间是 8-10 位；过短的字符串会被 ParseInt 当成合法 base36，
	// 必须同时限制长度和下限，否则 "not-a-timestamp" 会被误读成一个极早的时间戳。
	if len(first) < 8 || len(first) > 12 {
		return time.Time{}, false
	}
	millis, err := strconv.ParseInt(first, 36, 64)
	if err != nil || millis < 1577836800000 {
		return time.Time{}, false
	}
	for _, ch := range text {
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' || ch == ':' || ch == '.' {
			continue
		}
		return time.Time{}, false
	}
	return time.UnixMilli(millis), true
}

func validateSubmitID(submitID string, now time.Time, retentionDays int) error {
	if submitID == "" {
		return nil
	}
	issuedAt, ok := submitIDIssuedAt(submitID)
	if !ok {
		return fmt.Errorf("%w: 提交标识格式错误", ErrJobInvalid)
	}
	if retentionDays <= 0 {
		retentionDays = defaultJobRetentionDays
	}
	if issuedAt.After(now.Add(5 * time.Minute)) {
		return fmt.Errorf("%w: 提交标识签发时间无效", ErrJobInvalid)
	}
	if now.Sub(issuedAt) > time.Duration(retentionDays)*24*time.Hour {
		return ErrIdempotencyExpired
	}
	return nil
}

// generationRequestFingerprint 对完成规范化后的最终请求做指纹。
// 同一 submitId 必须携带完全相同的内容；任何模型/渠道/提示词/参考图/速度变化都算不同请求。
type generationRequestFingerprintInput struct {
	Kind           string          `json:"kind"`
	Model          string          `json:"model"`
	TargetURL      string          `json:"targetUrl"`
	Method         string          `json:"method"`
	ContentType    string          `json:"contentType"`
	Headers        json.RawMessage `json:"headers"`
	BodySHA256     string          `json:"bodySha256"`
	CredentialID   string          `json:"credentialId"`
	UserModelID    string          `json:"userModelId"`
	MidjourneyMode string          `json:"midjourneyMode"`
	RequestParams  string          `json:"requestParams"`
}

func generationRequestFingerprint(input generationRequestFingerprintInput) string {
	raw, _ := json.Marshal(input)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func sha256Hex(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

// findIdempotentJob 在真正扣点前检查是否已有同键记录。
// 返回 nil,nil 表示没有记录，可以继续创建；返回 job 表示应直接复用原任务。
func (s *GenerationJobService) findIdempotentJob(userID, submitID, fingerprint string, now time.Time) (*GenerationJobView, error) {
	if submitID == "" {
		return nil, nil
	}
	var record model.GenerationJobIdempotency
	err := s.db.Where("user_id = ? AND submit_id = ?", userID, submitID).First(&record).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !record.ExpiresAt.IsZero() && now.After(record.ExpiresAt) {
		return nil, ErrIdempotencyExpired
	}
	if record.Fingerprint != fingerprint {
		return nil, ErrIdempotencyConflict
	}
	var job model.GenerationJob
	err = s.db.Select(jobViewColumns).Where("id = ? AND user_id = ?", record.JobID, userID).First(&job).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrIdempotencyExpired
	}
	if err != nil {
		return nil, err
	}
	view := jobView(&job)
	return &view, nil
}

// resolveIdempotentConflict 在唯一约束冲突（事务已回滚）后重新读取幂等记录。
// 唯一冲突不能当普通错误返回，也不能重复扣点；应返回既有任务或明确的冲突/过期。
func (s *GenerationJobService) resolveIdempotentConflict(userID, submitID, fingerprint string, now time.Time) (*GenerationJobView, error) {
	for attempt := 0; attempt < 5; attempt++ {
		var record model.GenerationJobIdempotency
		err := s.db.Where("user_id = ? AND submit_id = ?", userID, submitID).First(&record).Error
		if err == nil {
			if !record.ExpiresAt.IsZero() && now.After(record.ExpiresAt) {
				return nil, ErrIdempotencyExpired
			}
			if record.Fingerprint != fingerprint {
				return nil, ErrIdempotencyConflict
			}
			var job model.GenerationJob
			err = s.db.Select(jobViewColumns).Where("id = ? AND user_id = ?", record.JobID, userID).First(&job).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, ErrIdempotencyExpired
			}
			if err != nil {
				return nil, err
			}
			view := jobView(&job)
			return &view, nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		time.Sleep(10 * time.Millisecond)
	}
	return nil, ErrIdempotencyInProgress
}

// GetBySubmitID 用同一 submitId 做只读核对，返回原任务。
func (s *GenerationJobService) GetBySubmitID(userID, submitID string) (*GenerationJobView, error) {
	submitID = strings.TrimSpace(submitID)
	if submitID == "" {
		return nil, ErrIdempotencyNotFound
	}
	settings := s.settings.Read()
	if err := validateSubmitID(submitID, time.Now(), settings.RetentionDays); err != nil {
		if errors.Is(err, ErrIdempotencyExpired) {
			return nil, ErrIdempotencyExpired
		}
		return nil, ErrIdempotencyNotFound
	}
	if issuedAt, ok := submitIDIssuedAt(submitID); ok {
		cleaned, err := s.submitIDWasCleaned(issuedAt)
		if err != nil {
			return nil, err
		}
		if cleaned {
			return nil, ErrIdempotencyExpired
		}
	}
	var record model.GenerationJobIdempotency
	err := s.db.Where("user_id = ? AND submit_id = ?", userID, submitID).First(&record).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrIdempotencyNotFound
	}
	if err != nil {
		return nil, err
	}
	if !record.ExpiresAt.IsZero() && time.Now().After(record.ExpiresAt) {
		return nil, ErrIdempotencyExpired
	}
	var job model.GenerationJob
	err = s.db.Select(jobViewColumns).Where("id = ? AND user_id = ?", record.JobID, userID).First(&job).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrIdempotencyExpired
	}
	if err != nil {
		return nil, err
	}
	view := jobView(&job)
	return &view, nil
}

// submitIDWasCleaned 判断某签发时间是否已经落在历史清理水位之下。
func (s *GenerationJobService) submitIDWasCleaned(issuedAt time.Time) (bool, error) {
	var watermark model.GenerationJobIdempotencyWatermark
	err := s.db.First(&watermark, 1).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return !issuedAt.After(watermark.MaxCleanedIssuedAt), nil
}

// cleanupExpiredIdempotency 删除超过保留期的幂等记录；任务记录清理不级联删除它。
// 删除前把本批最大签发时间写入单行水位：之后管理员即使调大保留期，已清理的旧键也只会返回 410。
func (s *GenerationJobService) cleanupExpiredIdempotency(now time.Time) error {
	return s.db.Transaction(func(tx *gorm.DB) error {
		var expired model.GenerationJobIdempotency
		err := tx.Select("created_at").Where("expires_at < ?", now).Order("created_at DESC").Limit(1).First(&expired).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err == nil && !expired.CreatedAt.IsZero() {
			var watermark model.GenerationJobIdempotencyWatermark
			findErr := tx.First(&watermark, 1).Error
			switch {
			case errors.Is(findErr, gorm.ErrRecordNotFound):
				watermark = model.GenerationJobIdempotencyWatermark{ID: 1, MaxCleanedIssuedAt: expired.CreatedAt}
				if err := tx.Create(&watermark).Error; err != nil {
					return err
				}
			case findErr != nil:
				return findErr
			case expired.CreatedAt.After(watermark.MaxCleanedIssuedAt):
				if err := tx.Model(&watermark).Update("max_cleaned_issued_at", expired.CreatedAt).Error; err != nil {
					return err
				}
			}
		}
		return tx.Where("expires_at < ?", now).Delete(&model.GenerationJobIdempotency{}).Error
	})
}

// insertIdempotencyRecord 在事务内尝试占位。ON CONFLICT DO NOTHING 在 PostgreSQL/SQLite 都可用。
// 返回 false 表示同键记录已存在（事务应回滚并在事务外回查），不能继续扣点。
func insertIdempotencyRecord(tx *gorm.DB, record *model.GenerationJobIdempotency) (bool, error) {
	result := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(record)
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected > 0, nil
}
