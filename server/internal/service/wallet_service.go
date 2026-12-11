package service

import (
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

var ErrRelayNotBound = errors.New("还没有绑定 MOAI 账号")

// WalletService 负责 MOAI 账号绑定、余额同步，以及 BYOK 请求的分组/key 解析。
type WalletService struct {
	db       *gorm.DB
	cipher   *crypto.Cipher
	moai     *MoaiClient
	settings *RelaySettingsService

	pricingMu sync.Mutex
	pricing   []MoaiPricing
	pricingAt time.Time
}

func NewWalletService(db *gorm.DB, cipher *crypto.Cipher, moai *MoaiClient, settings *RelaySettingsService) *WalletService {
	return &WalletService{db: db, cipher: cipher, moai: moai, settings: settings}
}

// RelaySettings 返回当前生效的中转站配置（管理员后台可改）。
func (s *WalletService) RelaySettings() RelaySettings {
	return s.settings.Get()
}

// SaveRelaySettings 保存中转站配置；保存后立即生效，不需要重启。
func (s *WalletService) SaveRelaySettings(input RelaySettings) (RelaySettings, error) {
	saved, err := s.settings.Save(input)
	if err != nil {
		return RelaySettings{}, err
	}
	// 换中转站后价格表也要重新拉，否则自动选组最多会沿用旧站的缓存 5 分钟。
	s.pricingMu.Lock()
	s.pricing = nil
	s.pricingAt = time.Time{}
	s.pricingMu.Unlock()
	return saved, nil
}

type WalletBindingView struct {
	Bound            bool        `json:"bound"`
	Status           string      `json:"status"`
	Username         string      `json:"username"`
	DisplayName      string      `json:"displayName"`
	Group            string      `json:"group"`
	Quota            int64       `json:"quota"`
	UsedQuota        int64       `json:"usedQuota"`
	QuotaPerUnit     int64       `json:"quotaPerUnit"`
	QuotaDisplayType string      `json:"quotaDisplayType"`
	SyncedAt         string      `json:"syncedAt"`
	Groups           []MoaiGroup `json:"groups"`
	KeyGroups        []string    `json:"keyGroups"`
	ConsoleURL       string      `json:"consoleUrl"`
}

type WalletSummary struct {
	Balance float64           `json:"balance"`
	Binding WalletBindingView `json:"binding"`
}

// Summary 返回平台点数与 MOAI 绑定状态（余额取最近一次同步的快照）。
func (s *WalletService) Summary(userID string) (WalletSummary, error) {
	var user model.User
	if err := s.db.Select("credit_balance").Where("id = ?", userID).First(&user).Error; err != nil {
		return WalletSummary{}, err
	}
	summary := WalletSummary{Balance: CentsToCredits(user.CreditBalance)}
	binding, err := s.loadBinding(userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return summary, nil
		}
		return WalletSummary{}, err
	}
	summary.Binding = s.bindingView(binding)
	return summary, nil
}

// Bind 校验访问令牌并保存绑定。不会立即创建 API Key，等真正用到某个分组时再懒创建。
func (s *WalletService) Bind(userID, accessToken string) (WalletSummary, error) {
	token := strings.TrimSpace(accessToken)
	if token == "" {
		return WalletSummary{}, errors.New("请填写 MOAI 访问令牌")
	}
	user, groups, status, err := s.moai.Validate(token)
	if err != nil {
		return WalletSummary{}, err
	}
	cipherText, err := s.cipher.Encrypt(token)
	if err != nil {
		return WalletSummary{}, err
	}
	// 重新绑定等于换账号：先把旧账号下我们建的 key 删掉，再清本地记录。
	if existing, err := s.loadBinding(userID); err == nil {
		s.removeAllKeys(existing)
		if err := s.db.Where("binding_id = ?", existing.ID).Delete(&model.RelayKey{}).Error; err != nil {
			return WalletSummary{}, err
		}
		if err := s.db.Where("user_id = ?", userID).Delete(&model.RelayBinding{}).Error; err != nil {
			return WalletSummary{}, err
		}
	}
	groupsJSON, _ := json.Marshal(groups)
	binding := model.RelayBinding{
		ID:                newID(),
		UserID:            userID,
		BaseURL:           s.moai.BaseURL(),
		AccessTokenCipher: cipherText,
		RelayUserID:       user.ID,
		RelayUsername:     user.Username,
		RelayDisplayName:  user.DisplayName,
		RelayGroup:        user.Group,
		GroupsJSON:        groupsJSON,
		Quota:             user.Quota,
		UsedQuota:         user.UsedQuota,
		QuotaPerUnit:      status.QuotaPerUnit,
		QuotaDisplayType:  defaultString(status.QuotaDisplayType, "USD"),
		Status:            "active",
		SyncedAt:          time.Now(),
	}
	if err := s.db.Create(&binding).Error; err != nil {
		return WalletSummary{}, err
	}
	return s.Summary(userID)
}

// Refresh 重新拉取 MOAI 余额与可用分组。
func (s *WalletService) Refresh(userID string) (WalletSummary, error) {
	binding, err := s.loadBinding(userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return WalletSummary{}, ErrRelayNotBound
		}
		return WalletSummary{}, err
	}
	token, err := s.cipher.Decrypt(binding.AccessTokenCipher)
	if err != nil {
		return WalletSummary{}, errors.New("绑定信息损坏，请重新绑定")
	}
	user, groups, status, err := s.moai.Validate(token)
	if err != nil {
		s.db.Model(&model.RelayBinding{}).Where("id = ?", binding.ID).Updates(map[string]any{
			"status": "invalid", "updated_at": time.Now(),
		})
		return WalletSummary{}, err
	}
	groupsJSON, _ := json.Marshal(groups)
	if err := s.db.Model(&model.RelayBinding{}).Where("id = ?", binding.ID).Updates(map[string]any{
		"relay_user_id":      user.ID,
		"relay_username":     user.Username,
		"relay_display_name": user.DisplayName,
		"relay_group":        user.Group,
		"groups_json":        groupsJSON,
		"quota":              user.Quota,
		"used_quota":         user.UsedQuota,
		"quota_per_unit":     status.QuotaPerUnit,
		"quota_display_type": defaultString(status.QuotaDisplayType, "USD"),
		"status":             "active",
		"synced_at":          time.Now(),
		"updated_at":         time.Now(),
	}).Error; err != nil {
		return WalletSummary{}, err
	}
	return s.Summary(userID)
}

// Unbind 解绑并尽量删除我们在 MOAI 里创建的 API Key。
func (s *WalletService) Unbind(userID string) error {
	binding, err := s.loadBinding(userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return err
	}
	s.removeAllKeys(binding)
	if err := s.db.Where("binding_id = ?", binding.ID).Delete(&model.RelayKey{}).Error; err != nil {
		return err
	}
	return s.db.Where("id = ?", binding.ID).Delete(&model.RelayBinding{}).Error
}

// RelayGroups 返回 MOAI 全部分组名称，供后台配置「中转分组」下拉使用。
func (s *WalletService) RelayGroups() ([]string, error) {
	rows, err := s.pricingCached()
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	out := make([]string, 0, 16)
	for _, row := range rows {
		for _, group := range row.Groups {
			group = strings.TrimSpace(group)
			if group == "" || seen[group] {
				continue
			}
			seen[group] = true
			out = append(out, group)
		}
	}
	sort.Strings(out)
	return out, nil
}

type RelayUsageView struct {
	ID        int64  `json:"id"`
	CreatedAt int64  `json:"createdAt"`
	Type      int    `json:"type"`
	Content   string `json:"content"`
	TokenName string `json:"tokenName"`
	ModelName string `json:"modelName"`
	Quota     int64  `json:"quota"`
	UseTime   int64  `json:"useTime"`
}

// Usage 读取用户 MOAI 账号最近的调用日志（钱包里的「MOAI 用量」）。
func (s *WalletService) Usage(userID string, page, size int, start, end int64) ([]RelayUsageView, int64, error) {
	binding, err := s.loadBinding(userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, 0, ErrRelayNotBound
		}
		return nil, 0, err
	}
	token, err := s.cipher.Decrypt(binding.AccessTokenCipher)
	if err != nil {
		return nil, 0, errors.New("绑定信息损坏，请重新绑定")
	}
	if page < 0 {
		page = 0
	}
	if size <= 0 || size > 50 {
		size = 20
	}
	if start <= 0 || end <= start {
		// 没传范围时默认取「服务器当天」；正常由前端传用户本地时区的当天起止。
		now := time.Now()
		start = time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).Unix()
		end = now.Unix()
	}
	rows, total, err := s.moai.UsageLogs(token, page, size, start, end)
	if err != nil {
		return nil, 0, err
	}
	views := make([]RelayUsageView, 0, len(rows))
	for _, row := range rows {
		views = append(views, RelayUsageView{
			ID: row.ID, CreatedAt: row.CreatedAt, Type: row.Type, Content: row.Content,
			TokenName: row.TokenName, ModelName: row.ModelName, Quota: row.Quota, UseTime: row.UseTime,
		})
	}
	return views, total, nil
}

// BYOKRoute 是一次生成请求的 BYOK 路由计划。
type BYOKRoute struct {
	BindingID   string
	UserID      string
	AccessToken string
	Designated  bool
	Groups      []string
	LastGroup   string
}

// Plan 判断这次请求是否走用户自己的 MOAI 账号，并算好要尝试的分组顺序。
// applicable=false 表示继续走平台渠道密钥（未绑定或渠道不属于同一个 MOAI 中转）。
func (s *WalletService) Plan(userID, credentialID, modelName string) (*BYOKRoute, bool, error) {
	binding, err := s.loadBinding(userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, false, nil
		}
		return nil, false, err
	}
	if credentialID == "" {
		return nil, false, nil
	}
	channelBase, relayGroup, err := s.channelInfo(credentialID, modelName)
	if err != nil {
		return nil, false, err
	}
	settings := s.settings.Get()
	// 渠道域名命中管理员配置的匹配规则才走 BYOK。
	if channelBase == "" || !matchRelayPatterns(channelBase, settings.HostPatterns) {
		return nil, false, nil
	}
	// 绑定记录还停留在旧中转站时，先让用户重新绑定，避免拿旧账号的 key 调新站。
	if !sameProviderHost(binding.BaseURL, settings.BaseURL) {
		return nil, true, errors.New("中转站配置已变更，请到钱包重新绑定 MOAI 账号")
	}
	if binding.Status != "active" {
		return nil, true, errors.New("MOAI 绑定已失效，请到钱包重新绑定")
	}
	token, err := s.cipher.Decrypt(binding.AccessTokenCipher)
	if err != nil {
		return nil, true, errors.New("绑定信息损坏，请到钱包重新绑定")
	}
	route := &BYOKRoute{BindingID: binding.ID, UserID: userID, AccessToken: token, LastGroup: binding.LastGroup}
	// 轮询/查询类请求没有 model 字段：沿用最近一次生成的分组 key。
	if strings.TrimSpace(modelName) == "" {
		if binding.LastGroup == "" {
			return nil, false, nil
		}
		route.Groups = []string{binding.LastGroup}
		return route, true, nil
	}
	groups := bindingGroups(binding)
	if strings.TrimSpace(relayGroup) != "" {
		if !containsGroup(groups, relayGroup) {
			return nil, true, fmt.Errorf("你的 MOAI 账号没有分组「%s」的权限，请联系管理员或重新绑定", relayGroup)
		}
		route.Designated = true
		route.Groups = []string{relayGroup}
		return route, true, nil
	}
	auto, err := s.autoGroups(modelName, groups)
	if err != nil {
		return nil, true, err
	}
	route.Groups = auto
	return route, true, nil
}

// RouteForJob 用任务里记录的绑定与候选分组重建 BYOK 路由。
//
// 生成任务可能在不同进程、甚至服务重启之后才执行，所以任务里只存绑定 ID 和分组名，
// 执行阶段再按绑定重新解密访问令牌，真实 API Key 始终按需从 RelayKey 取。
func (s *WalletService) RouteForJob(userID, bindingID string, groups []string) (*BYOKRoute, error) {
	binding, err := s.loadBinding(userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, errors.New("MOAI 绑定已失效，请重新绑定或重新提交生成")
		}
		return nil, err
	}
	if bindingID != "" && binding.ID != bindingID {
		return nil, errors.New("MOAI 绑定已变更，请重新提交生成")
	}
	if binding.Status != "active" {
		return nil, errors.New("MOAI 绑定已失效，请到钱包重新绑定")
	}
	token, err := s.cipher.Decrypt(binding.AccessTokenCipher)
	if err != nil {
		return nil, errors.New("绑定信息损坏，请到钱包重新绑定")
	}
	return &BYOKRoute{BindingID: binding.ID, UserID: userID, AccessToken: token, LastGroup: binding.LastGroup, Groups: groups}, nil
}

// KeyForGroup 取某个分组对应的 API Key，没有就创建并缓存。
func (s *WalletService) KeyForGroup(route *BYOKRoute, group string) (string, error) {
	group = strings.TrimSpace(group)
	if group == "" {
		return "", errors.New("分组为空")
	}
	var row model.RelayKey
	err := s.db.Where("binding_id = ? AND group_name = ? AND status = ?", route.BindingID, group, "active").First(&row).Error
	if err == nil {
		key, decryptErr := s.cipher.Decrypt(row.APIKeyCipher)
		if decryptErr == nil && key != "" {
			return key, nil
		}
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return "", err
	}
	name := relayKeyName(route.UserID, group)
	tokenID, err := s.moai.CreateToken(route.AccessToken, name, group)
	if err != nil {
		return "", fmt.Errorf("创建「%s」分组的 API Key 失败: %w", group, err)
	}
	key, err := s.moai.RevealKey(route.AccessToken, tokenID)
	if err != nil {
		_ = s.moai.DeleteToken(route.AccessToken, tokenID)
		return "", fmt.Errorf("读取「%s」分组密钥失败: %w", group, err)
	}
	cipherText, err := s.cipher.Encrypt(key)
	if err != nil {
		return "", err
	}
	newRow := model.RelayKey{ID: newID(), BindingID: route.BindingID, GroupName: group, RelayTokenID: tokenID, APIKeyCipher: cipherText, Status: "active"}
	if err := s.db.Create(&newRow).Error; err != nil {
		return "", err
	}
	return key, nil
}

// MarkUsed 记录最近一次成功使用的分组，供后续轮询复用同一把 key。
func (s *WalletService) MarkUsed(bindingID, group string) error {
	return s.db.Model(&model.RelayBinding{}).Where("id = ?", bindingID).Updates(map[string]any{
		"last_group": group, "updated_at": time.Now(),
	}).Error
}

// InvalidateKey 标记分组 key 失效（如上游返回 401/403），下次会重建。
func (s *WalletService) InvalidateKey(route *BYOKRoute, group string) {
	var row model.RelayKey
	if err := s.db.Where("binding_id = ? AND group_name = ?", route.BindingID, group).First(&row).Error; err != nil {
		return
	}
	if row.RelayTokenID > 0 {
		_ = s.moai.DeleteToken(route.AccessToken, row.RelayTokenID)
	}
	s.db.Where("id = ?", row.ID).Delete(&model.RelayKey{})
}

func (s *WalletService) loadBinding(userID string) (model.RelayBinding, error) {
	var binding model.RelayBinding
	err := s.db.Where("user_id = ?", userID).First(&binding).Error
	return binding, err
}

func (s *WalletService) bindingView(binding model.RelayBinding) WalletBindingView {
	groups := bindingGroups(binding)
	keyGroups := []string{}
	var keys []model.RelayKey
	if err := s.db.Where("binding_id = ? AND status = ?", binding.ID, "active").Order("created_at ASC").Find(&keys).Error; err == nil {
		for _, key := range keys {
			keyGroups = append(keyGroups, key.GroupName)
		}
	}
	syncedAt := ""
	if !binding.SyncedAt.IsZero() {
		syncedAt = binding.SyncedAt.Format(time.RFC3339)
	}
	return WalletBindingView{
		Bound:            true,
		Status:           binding.Status,
		Username:         binding.RelayUsername,
		DisplayName:      binding.RelayDisplayName,
		Group:            binding.RelayGroup,
		Quota:            binding.Quota,
		UsedQuota:        binding.UsedQuota,
		QuotaPerUnit:     binding.QuotaPerUnit,
		QuotaDisplayType: binding.QuotaDisplayType,
		SyncedAt:         syncedAt,
		Groups:           groups,
		KeyGroups:        keyGroups,
		ConsoleURL:       s.settings.Get().ConsoleURL,
	}
}

// channelInfo 返回渠道 Base URL 与该模型配置的指定分组。
func (s *WalletService) channelInfo(credentialID, modelName string) (string, string, error) {
	var row struct {
		BaseURL string
	}
	err := s.db.Table("channel_credentials").
		Select("channels.base_url AS base_url").
		Joins("JOIN channels ON channels.id = channel_credentials.channel_id").
		Where("channel_credentials.id = ?", credentialID).
		Scan(&row).Error
	if err != nil || row.BaseURL == "" {
		return "", "", nil
	}
	relayGroup := ""
	if strings.TrimSpace(modelName) != "" {
		_ = s.db.Model(&model.ChannelModel{}).
			Where("credential_id = ? AND model_name = ?", credentialID, modelName).
			Pluck("relay_group", &relayGroup).Error
	}
	return row.BaseURL, strings.TrimSpace(relayGroup), nil
}

// autoGroups 自动模式：模型 enable_groups 与用户可用分组的交集，按实际价格低到高排序。
// New API 的图片分组价格体现在分组 ratio 上（如 0.009/0.011/0.15），固定价模型还要乘 model_price。
func (s *WalletService) autoGroups(modelName string, userGroups []MoaiGroup) ([]string, error) {
	rows, err := s.pricingCached()
	if err != nil {
		return nil, err
	}
	type candidate struct {
		group string
		price float64
	}
	best := map[string]float64{}
	for _, row := range rows {
		if row.ModelName != modelName {
			continue
		}
		base := row.Price
		if base <= 0 {
			base = row.Ratio
		}
		if base <= 0 {
			base = 1
		}
		for _, group := range row.Groups {
			var ratio float64
			for _, item := range userGroups {
				if item.Name == group {
					ratio = item.Ratio
					break
				}
			}
			if ratio <= 0 {
				continue
			}
			price := base * ratio
			if current, ok := best[group]; !ok || price < current {
				best[group] = price
			}
		}
	}
	if len(best) == 0 {
		return nil, fmt.Errorf("你的 MOAI 账号没有模型「%s」的可用分组", modelName)
	}
	candidates := make([]candidate, 0, len(best))
	for group, price := range best {
		candidates = append(candidates, candidate{group: group, price: price})
	}
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].price == candidates[j].price {
			return candidates[i].group < candidates[j].group
		}
		return candidates[i].price < candidates[j].price
	})
	out := make([]string, 0, len(candidates))
	for _, item := range candidates {
		out = append(out, item.group)
	}
	return out, nil
}

func containsGroup(items []MoaiGroup, target string) bool {
	for _, item := range items {
		if item.Name == target {
			return true
		}
	}
	return false
}

// pricingCached 缓存模型价格 5 分钟，避免每次请求都打 MOAI。
func (s *WalletService) pricingCached() ([]MoaiPricing, error) {
	s.pricingMu.Lock()
	defer s.pricingMu.Unlock()
	if len(s.pricing) > 0 && time.Since(s.pricingAt) < 5*time.Minute {
		return s.pricing, nil
	}
	rows, err := s.moai.Pricing()
	if err != nil {
		if len(s.pricing) > 0 {
			return s.pricing, nil
		}
		return nil, fmt.Errorf("获取 MOAI 模型分组失败: %w", err)
	}
	s.pricing = rows
	s.pricingAt = time.Now()
	return rows, nil
}

func (s *WalletService) removeAllKeys(binding model.RelayBinding) {
	token, err := s.cipher.Decrypt(binding.AccessTokenCipher)
	if err != nil {
		return
	}
	var keys []model.RelayKey
	if err := s.db.Where("binding_id = ?", binding.ID).Find(&keys).Error; err != nil {
		return
	}
	for _, key := range keys {
		if key.RelayTokenID > 0 {
			_ = s.moai.DeleteToken(token, key.RelayTokenID)
		}
	}
}

func bindingGroups(binding model.RelayBinding) []MoaiGroup {
	var groups []MoaiGroup
	if len(binding.GroupsJSON) > 0 {
		_ = json.Unmarshal(binding.GroupsJSON, &groups)
	}
	if groups == nil {
		groups = []MoaiGroup{}
	}
	return groups
}

// matchRelayPatterns 判断渠道 host 是否命中管理员配置的逗号分隔域名规则。
// 规则里的 *.moai.wiki 会同时匹配 moai.wiki 和它的子域。
func matchRelayPatterns(channelBaseURL, patterns string) bool {
	host := hostOf(channelBaseURL)
	if host == "" {
		return false
	}
	for _, pattern := range strings.Split(patterns, ",") {
		pattern = strings.ToLower(strings.TrimSpace(pattern))
		pattern = strings.TrimPrefix(pattern, "*.")
		if pattern == "" {
			continue
		}
		if host == pattern || strings.HasSuffix(host, "."+pattern) {
			return true
		}
	}
	return false
}

// sameProviderHost 判断绑定记录和当前 Base URL 是否还是同一套中转站域名。
func sameProviderHost(left, right string) bool {
	leftHost, rightHost := hostOf(left), hostOf(right)
	if leftHost == "" || rightHost == "" {
		return false
	}
	if leftHost == rightHost {
		return true
	}
	return registeredDomain(leftHost) == registeredDomain(rightHost)
}

func registeredDomain(host string) string {
	parts := strings.Split(host, ".")
	if len(parts) <= 2 {
		return host
	}
	return strings.Join(parts[len(parts)-2:], ".")
}
func hostOf(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return strings.ToLower(parsed.Hostname())
}

func containsString(items []string, target string) bool {
	for _, item := range items {
		if item == target {
			return true
		}
	}
	return false
}

// relayKeyName 生成 MOAI 令牌名。
// MOAI 的令牌名按字节截断（中文分组名会被截），所以这里只用 ASCII：
// canvas-<用户ID前8位>-<分组名哈希8位>，既短又稳定，方便按名称找回刚创建的令牌。
func relayKeyName(userID, group string) string {
	short := userID
	if len(short) > 8 {
		short = short[:8]
	}
	sum := md5.Sum([]byte(group))
	return "canvas-" + short + "-" + hex.EncodeToString(sum[:4])
}
