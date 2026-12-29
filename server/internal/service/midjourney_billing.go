package service

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"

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

// MidjourneyNativeBillingCandidates 按原生异步协议的提示词规则返回计价候选。
// 与 MJ Proxy 不同，AnyModelX 原生协议不按 --ar / --q 分档：
//   - 标准生图：基础价（候选 mj:imagine，回退 1K|medium 档 → 基础价）
//   - --hd / --sd（V8.1、V8.2、Niji 8）：2 倍价（候选 mj:imagine_hd，回退 2K|high 档）
//   - V9（--v 9 / --version 9）：只支持标准生图，不允许 --hd/--q，固定标准价
//
// 这里只从提示词判断；版本/参数是否被上游接受仍由上游校验。
func MidjourneyNativeBillingCandidates(prompt string) []string {
	if midjourneyNativePromptV9(prompt) {
		return []string{"mj:imagine"}
	}
	if midjourneyNativePromptHD(prompt) {
		return []string{"mj:imagine_hd"}
	}
	return []string{"mj:imagine"}
}

// MidjourneyNativeActionCandidates 返回某个原生动作的计价候选。
// 操作来自按钮的 operation 字段（不是前端传的任意字符串）。
func MidjourneyNativeActionCandidates(operation string) []string {
	normalized := mediapayload.NormalizeMidjourneyOperation(operation)
	if normalized == "" {
		return nil
	}
	return []string{"mj:" + normalized}
}

func midjourneyNativePromptV9(prompt string) bool {
	fields := strings.Fields(strings.ToLower(prompt))
	for index := 0; index < len(fields); index++ {
		field := fields[index]
		value := ""
		switch {
		case field == "--v" || field == "--version":
			if index+1 < len(fields) {
				value = fields[index+1]
				index++
			}
		case strings.HasPrefix(field, "--v="):
			value = strings.TrimPrefix(field, "--v=")
		case strings.HasPrefix(field, "--version="):
			value = strings.TrimPrefix(field, "--version=")
		}
		if value == "9" {
			return true
		}
	}
	return false
}

func midjourneyNativePromptHD(prompt string) bool {
	for _, field := range strings.Fields(strings.ToLower(prompt)) {
		if field == "--hd" || field == "--sd" {
			return true
		}
	}
	return false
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
