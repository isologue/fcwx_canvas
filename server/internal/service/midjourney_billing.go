package service

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/isologue/fcwx/server/internal/mediapayload"
)

// MidjourneyIIAPIFormat 是 Midjourney Proxy（MJ 协议）的渠道协议标识。
// 与旧的 midjourney 协议区分：旧协议走 OpenAI Images 兼容接口，新协议走
// /mj/submit/imagine 与 /mj/task/<id>/fetch。
const MidjourneyIIAPIFormat = "midjourney_ii"

// MidjourneyNativeAPIFormat 是 Midjourney 原生异步协议（AnyModelX）的渠道协议标识。
// 与 MJ Proxy（midjourney_ii）区分：原生协议走 /v1/midjourney/tasks 与顶层 id/status/data/actions。
const MidjourneyNativeAPIFormat = "midjourney_native"

// IsMidjourneyIIFormat 判断渠道协议是否为 Midjourney Proxy 协议。
func IsMidjourneyIIFormat(apiFormat string) bool {
	return strings.EqualFold(strings.TrimSpace(apiFormat), MidjourneyIIAPIFormat)
}

// IsMidjourneyNativeFormat 判断渠道协议是否为 Midjourney 原生异步协议。
func IsMidjourneyNativeFormat(apiFormat string) bool {
	return strings.EqualFold(strings.TrimSpace(apiFormat), MidjourneyNativeAPIFormat)
}

// IsMidjourneyNativeImagineURL 判断请求地址是否为原生异步协议的创建任务接口。
func IsMidjourneyNativeImagineURL(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	path := strings.TrimRight(strings.ToLower(parsed.Path), "/")
	return strings.HasSuffix(path, "/midjourney/tasks")
}

// IsMidjourneyNativeEndpointURL 判断地址是否属于 Midjourney 原生协议的任一接口。
func IsMidjourneyNativeEndpointURL(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(parsed.Path), "/midjourney/")
}

// isMidjourneyNativeActionURL 判断请求地址是否为原生异步协议的动作接口：
// /v1/midjourney/tasks/<父任务 ID>/actions。
func isMidjourneyNativeActionURL(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	path := strings.ToLower(parsed.Path)
	return strings.Contains(path, "/midjourney/tasks/") && strings.HasSuffix(strings.TrimRight(path, "/"), "/actions")
}

// midjourneyNativeActionURLFromSource 由源任务的地址推导原生动作地址：
// 保留协议、域名与 /midjourney/ 之前的前缀，动作挂到源任务的上游任务号上。
func midjourneyNativeActionURLFromSource(sourceURL, upstreamTaskID string) string {
	parsed, err := url.Parse(strings.TrimSpace(sourceURL))
	if err != nil || parsed.Host == "" || strings.TrimSpace(upstreamTaskID) == "" {
		return ""
	}
	path := parsed.Path
	index := strings.Index(strings.ToLower(path), "/midjourney/")
	if index < 0 {
		return ""
	}
	base := path[:index]
	parsed.Path = strings.TrimRight(base, "/") + "/midjourney/tasks/" + mediapayload.EscapeTaskID(upstreamTaskID) + "/actions"
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String()
}

// Native flags that affect V9 price must be normalized before both quoting and submission.
var nativeMJPriceFlagPattern = regexp.MustCompile("(?i)(?:--|[—–－]{1,2})(version|v|niji|hd|sd|thinking|draft|quality|q|aspect|ar)\\b")
var nativeMJFlagSpacePattern = regexp.MustCompile(`\s+--`)

func canonicalNativeMJPrompt(prompt string) string {
	prompt = nativeMJPriceFlagPattern.ReplaceAllStringFunc(prompt, func(flag string) string {
		m := nativeMJPriceFlagPattern.FindStringSubmatch(flag)
		return " --" + strings.ToLower(m[1])
	})
	return strings.TrimSpace(nativeMJFlagSpacePattern.ReplaceAllString(prompt, " --"))
}

type nativeMJPromptFlags struct {
	version                          string
	versions                         int
	duplicate, invalidPriceFlag      bool
	hd, sd, thinking, draft, quality bool
	aspect                           string
}

func nativeMJFlags(prompt string) nativeMJPromptFlags {
	var flags nativeMJPromptFlags
	fields := strings.Fields(canonicalNativeMJPrompt(prompt))
	seen := map[string]bool{}
	for i, field := range fields {
		key, value, hasValue := strings.Cut(strings.ToLower(field), "=")
		switch key {
		case "--hd", "--sd", "--thinking", "--draft":
			if seen[key] {
				flags.duplicate = true
			}
			seen[key] = true
		}
		next := ""
		if i+1 < len(fields) && !strings.HasPrefix(fields[i+1], "--") {
			next = fields[i+1]
		}
		if !hasValue {
			value = next
		}
		// Draft is a discounted bare V9 flag. Do not price malformed/ambiguous draft modes as half price.
		if key == "--draft" && (hasValue || next != "") {
			flags.invalidPriceFlag = true
		}
		if (key == "--hd" || key == "--sd") && hasValue {
			flags.invalidPriceFlag = true
		}
		if key == "--thinking" && hasValue && value != "0" {
			flags.invalidPriceFlag = true
		}
		switch key {
		case "--v", "--version":
			flags.version, flags.versions = value, flags.versions+1
		case "--niji":
			flags.version, flags.versions = "niji "+value, flags.versions+1
		case "--hd":
			flags.hd = true
		case "--sd":
			flags.sd = true
		case "--thinking":
			flags.thinking = value != "0"
		case "--draft":
			flags.draft = true
		case "--q", "--quality":
			flags.quality = true
		case "--ar", "--aspect":
			flags.aspect = strings.ReplaceAll(value, "：", ":")
		}
	}
	return flags
}

// validateNativeMJPrompt is shared by the real create and quote paths.
func validateNativeMJPrompt(prompt string) (string, error) {
	prompt = canonicalNativeMJPrompt(prompt)
	flags := nativeMJFlags(prompt)
	if flags.duplicate {
		return "", fmt.Errorf("%w: Midjourney 计价参数不能重复", ErrJobInvalid)
	}
	if flags.invalidPriceFlag {
		return "", fmt.Errorf("%w: Midjourney HD、标清和草稿使用独立开关；思考关闭使用 --thinking 0", ErrJobInvalid)
	}
	if flags.versions > 1 {
		return "", fmt.Errorf("%w: Midjourney 只能指定一个版本", ErrJobInvalid)
	}
	if flags.hd && flags.sd {
		return "", fmt.Errorf("%w: --hd 和 --sd 不能同时使用", ErrJobInvalid)
	}
	if flags.version != "9" {
		if flags.thinking || flags.draft {
			return "", fmt.Errorf("%w: 思考与草稿模式仅支持 V9", ErrJobInvalid)
		}
		return prompt, nil
	}
	if len(utf16.Encode([]rune(prompt))) > 6000 {
		return "", fmt.Errorf("%w: V9 提示词最多 6000 UTF-16 代码单元", ErrJobInvalid)
	}
	if flags.quality {
		return "", fmt.Errorf("%w: V9 不支持 --q / --quality", ErrJobInvalid)
	}
	if flags.draft && (flags.hd || flags.thinking) {
		return "", fmt.Errorf("%w: V9 草稿模式不能与 HD 或思考合用", ErrJobInvalid)
	}
	if flags.hd && flags.aspect != "" {
		w, h, ok := strings.Cut(flags.aspect, ":")
		width, werr := strconv.ParseFloat(w, 64)
		height, herr := strconv.ParseFloat(h, 64)
		if !ok || werr != nil || herr != nil || !(width > 0 && height > 0 && width/height >= .25 && width/height <= 4) {
			return "", fmt.Errorf("%w: V9 HD 画幅须在 1:4 至 4:1", ErrJobInvalid)
		}
	}
	return prompt, nil
}

// MidjourneyNativeBillingCandidates implements the documented V9 tiers.
func MidjourneyNativeBillingCandidates(prompt string) []string {
	flags := nativeMJFlags(prompt)
	if flags.version == "9" {
		switch {
		case flags.draft:
			return []string{"mj:imagine_draft"}
		case flags.hd && flags.thinking:
			return []string{"mj:imagine_hd_thinking"}
		case flags.thinking:
			return []string{"mj:imagine_thinking"}
		}
	}
	if flags.hd {
		return []string{"mj:imagine_hd"}
	}
	return []string{"mj:imagine"}
}

// V9 reroll inherits the generation tier; variations inherit ordinary/HD only.
// V9 editing and 4K have their own price keys. Legacy source operation prices stay unchanged.
func midjourneyNativeActionCandidatesForPrompt(operation, prompt string) []string {
	flags := nativeMJFlags(prompt)
	if flags.version == "9" {
		switch operation {
		case "reroll":
			return MidjourneyNativeBillingCandidates(prompt)
		case "variation":
			if flags.hd {
				return []string{"mj:imagine_hd"}
			}
			return []string{"mj:imagine"}
		case "pan", "zoom", "inpaint":
			return []string{"mj:v9_edit"}
		}
	}
	return MidjourneyNativeActionCandidates(operation)
}

func midjourneyNativeV9ChildPrompt(operation, prompt string) string {
	if nativeMJFlags(prompt).version != "9" || (operation != "variation" && operation != "enhance") {
		return prompt
	}
	// Variations use standard/HD; enhanced drafts become normal results.
	fields := strings.Fields(prompt)
	out := make([]string, 0, len(fields))
	for i := 0; i < len(fields); i++ {
		key, _, equal := strings.Cut(strings.ToLower(fields[i]), "=")
		if key == "--draft" {
			continue
		}
		if key == "--thinking" {
			if !equal && i+1 < len(fields) && fields[i+1] == "0" {
				i++
			}
			continue
		}
		out = append(out, fields[i])
	}
	return strings.Join(out, " ")
}

func MidjourneyNativeActionCandidates(operation string) []string {
	normalized := mediapayload.NormalizeMidjourneyOperation(operation)
	if normalized == "" {
		return nil
	}
	return []string{"mj:" + normalized}
}

// midjourneyNativeActionOperation 从源任务持久化的动作按钮里找 customId 对应的 operation。
// 动作的计价必须来自源任务实际返回的按钮（上游 operation），不能信客户端自报的动作类型。
func midjourneyNativeActionOperation(resultJSON []byte, customID string) (string, bool) {
	if len(resultJSON) == 0 || strings.TrimSpace(customID) == "" {
		return "", false
	}
	var stored struct {
		MJ struct {
			Buttons []struct {
				CustomID  string `json:"customId"`
				Label     string `json:"label"`
				Operation string `json:"operation"`
			} `json:"buttons"`
		} `json:"mj"`
	}
	if err := json.Unmarshal(resultJSON, &stored); err != nil {
		return "", false
	}
	for _, button := range stored.MJ.Buttons {
		if strings.TrimSpace(button.CustomID) != strings.TrimSpace(customID) {
			continue
		}
		operation := mediapayload.NormalizeMidjourneyOperation(button.Operation)
		if operation == "" {
			return "", false
		}
		// 二次校验：operation 必须与 customId 表达的动作一致；冲突/无法识别时拒绝，
		// 不静默采用上游给的便宜 operation（防渠道响应污染计费）。
		expected := mediapayload.NativeOperationForButton(button.CustomID, button.Label)
		if expected == "" || expected != operation {
			return "", false
		}
		return operation, true
	}
	return "", false
}

// IsMidjourneyEndpointURL 判断请求地址是否 MJ Proxy 协议接口（/mj/ 下的提交、查询等）。
func IsMidjourneyEndpointURL(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(parsed.Path), "/mj/")
}

// isMidjourneyActionURL 判断请求地址是否为 MJ Proxy 的动作接口（/mj/submit/action）。
func isMidjourneyActionURL(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(parsed.Path), "/mj/submit/action")
}

// isMidjourneySubmitURL 判断请求地址是否 MJ Proxy 的提交接口（/mj/submit/*）。
func isMidjourneySubmitURL(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(parsed.Path), "/mj/submit/")
}

// isGeminiModelActionURL 判断请求地址是否是 Gemini 的模型动作接口
// （/models/<model>:generateContent、:streamGenerateContent、:predictLongRunning）。
func isGeminiModelActionURL(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	path := strings.ToLower(parsed.Path)
	return strings.Contains(path, ":generatecontent") ||
		strings.Contains(path, ":streamgeneratecontent") ||
		strings.Contains(path, ":predictlongrunning")
}

// validateGenerationProtocolTarget 统一校验「渠道协议 ↔ 目标接口」：
// 不能只依赖前端按协议拼 URL，否则 OpenAI/Gemini 密钥可能被用来访问 MJ 原生/代理接口，
// 造成鉴权头、请求体与计费上下文错配。动作请求会先回源到源任务协议，再按源协议校验。
func validateGenerationProtocolTarget(apiFormat, targetURL string) error {
	format := strings.ToLower(strings.TrimSpace(apiFormat))
	if format == "" {
		// 凭据不可用/未配置协议时拿不到真实协议；普通用户仍会在后续候选校验被拒，
		// 管理员渠道调试保持既有直连行为。
		return nil
	}
	targetURL = strings.TrimSpace(targetURL)
	parsed, err := url.Parse(targetURL)
	if err != nil {
		return fmt.Errorf("%w: 上游地址无效", ErrJobInvalid)
	}
	path := strings.ToLower(parsed.Path)
	mjProxy := strings.Contains(path, "/mj/")
	mjNative := strings.Contains(path, "/midjourney/")
	geminiAction := isGeminiModelActionURL(targetURL)
	mismatch := func() error {
		return fmt.Errorf("%w: 渠道协议 %s 与目标接口不匹配", ErrJobInvalid, format)
	}
	switch format {
	case GrokAPIFormat:
		if !IsGrokImageGenerationURL(targetURL) && !IsGrokImageEditURL(targetURL) {
			return mismatch()
		}
	case MidjourneyNativeAPIFormat:
		if !mjNative || !(IsMidjourneyNativeImagineURL(targetURL) || isMidjourneyNativeActionURL(targetURL)) {
			return mismatch()
		}
	case MidjourneyIIAPIFormat:
		if !isMidjourneySubmitURL(targetURL) {
			return mismatch()
		}
	case "gemini":
		if !geminiAction {
			return mismatch()
		}
	default:
		// OpenAI 兼容 / MiniMax / SD / 旧 midjourney / 管理员直连：不得访问 MJ 专用接口或 Gemini 模型动作。
		if mjProxy || mjNative || geminiAction {
			return mismatch()
		}
	}
	return nil
}

// midjourneyActionURLFromSource 由源任务的提交地址推导动作提交地址：
// 保留协议、域名与路径前缀，把源路径里的 /mj/... 换成 /mj/submit/action。
func midjourneyActionURLFromSource(sourceURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(sourceURL))
	if err != nil || parsed.Host == "" {
		return ""
	}
	path := parsed.Path
	if index := strings.Index(strings.ToLower(path), "/mj/"); index >= 0 {
		path = path[:index]
	}
	parsed.Path = strings.TrimRight(path, "/") + "/mj/submit/action"
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String()
}

// MidjourneyBillingCandidates 按 prompt 里的 MJ 参数推导图片计价档位。
//
// MJ Proxy 没有结构化的清晰度/质量字段，档位只能从提示词里的原生参数读取：
//   - 清晰度：--hd → 2K；--ar 的比例超过 2:1 或低于 1:2 → 2K；其余 → 1K
//   - 质量：--q 0.25/0.5 → low，1 → medium，2 → high，4 → max；--hd 且未指定 --q 时按 high
//   - 缺省：1K|medium
//
// 返回的候选交给 UserModelUnitPrice 选档；要调整映射只改这里。
func MidjourneyBillingCandidates(prompt string) []string {
	resolution, quality := midjourneyPriceTier(prompt)
	return billingCandidates([]string{resolution}, []string{quality}, true)
}

func midjourneyPriceTier(prompt string) (string, string) {
	resolution, quality := "1K", "medium"
	hd := false
	explicitQuality := ""
	fields := strings.Fields(strings.ToLower(prompt))
	for index := 0; index < len(fields); index++ {
		field := fields[index]
		switch {
		case field == "--hd":
			hd = true
		case field == "--ar" || strings.HasPrefix(field, "--ar="):
			value := ""
			if strings.HasPrefix(field, "--ar=") {
				value = strings.TrimPrefix(field, "--ar=")
			} else if index+1 < len(fields) {
				value = fields[index+1]
				index++
			}
			if midjourneyWideAspect(value) {
				resolution = "2K"
			}
		case field == "--q" || strings.HasPrefix(field, "--q="):
			value := ""
			if strings.HasPrefix(field, "--q=") {
				value = strings.TrimPrefix(field, "--q=")
			} else if index+1 < len(fields) {
				value = fields[index+1]
				index++
			}
			if mapped := midjourneyQualityFromQ(value); mapped != "" {
				explicitQuality = mapped
			}
		}
	}
	if hd {
		resolution = "2K"
		if explicitQuality == "" {
			quality = "high"
		}
	}
	if explicitQuality != "" {
		quality = explicitQuality
	}
	return resolution, quality
}

// midjourneyWideAspect 判断 --ar 比例是否属于超宽/超长（≥2:1 或 ≤1:2）。
// MJ 在 21:9 这类比例下输出的像素明显更高，按 2K 档计费。
func midjourneyWideAspect(value string) bool {
	widthText, heightText, ok := strings.Cut(strings.TrimSpace(value), ":")
	if !ok {
		return false
	}
	width, widthErr := strconv.ParseFloat(widthText, 64)
	height, heightErr := strconv.ParseFloat(heightText, 64)
	if widthErr != nil || heightErr != nil || width <= 0 || height <= 0 {
		return false
	}
	ratio := width / height
	return ratio >= 2 || ratio <= 0.5
}

// midjourneyQualityFromQ 把 MJ 的 --q 数值映射到质量档位。
func midjourneyQualityFromQ(value string) string {
	number, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	if err != nil {
		return ""
	}
	switch {
	case number <= 0.5:
		return "low"
	case number <= 1:
		return "medium"
	case number <= 2:
		return "high"
	default:
		return "max"
	}
}

// midjourneyPromptFromBody 从 MJ 提交请求体里读提示词。
func midjourneyPromptFromBody(body []byte) string {
	var payload struct {
		Prompt string `json:"prompt"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return ""
	}
	return strings.TrimSpace(payload.Prompt)
}

// withMidjourneyPrompt 把服务端从请求体解析出的 prompt 写进调用日志参数，
// 覆盖前端可能传来的同名字段，保证动作任务的档位计算有可信来源。
func withMidjourneyPrompt(paramsRaw []byte, prompt string) []byte {
	params := map[string]any{}
	if len(paramsRaw) > 0 {
		_ = json.Unmarshal(paramsRaw, &params)
	}
	params["prompt"] = prompt
	raw, err := json.Marshal(params)
	if err != nil {
		return paramsRaw
	}
	return raw
}
