package service

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/url"
	"strconv"
	"strings"
)

// BillingParams 是从一次生成请求里推导出来的计费线索。
//
// 生成任务的请求体由前端拼好，扣点却在服务端完成，因此参数必须由服务端自己解析，
// 不能信任前端传来的 seconds / qualities，否则可以伪造参数少扣点数。
type BillingParams struct {
	Model        string
	Seconds      int64
	HasSeconds   bool
	ImageContext bool
	Qualities    []string
}

// maxBillingSeconds 是单次生成允许计费的最大时长（1 小时）。
const maxBillingSeconds int64 = 3600

// ErrBillingModelConflict 表示请求里同时声明了不同的模型，无法确定上游实际调用哪个。
var ErrBillingModelConflict = errors.New("计费模型不合法")

// ParseBillingParams 从目标地址、Content-Type 与请求体里解析计费线索。
// apiFormat 取渠道密钥的协议，只有真的是 Gemini 渠道时才认 imageSize。
//
// 时长、模型这类直接影响扣点的字段非法或不一致时返回错误，不能静默兜底：
// 兜底成 1 秒会让上游按 30 秒出片却只扣 1 秒，采信请求体模型会让
// 用户模型候选校验与实际调用的模型脱节。调用方应据此拒绝请求。
func ParseBillingParams(targetURL, contentType, apiFormat string, body []byte) (BillingParams, error) {
	params := BillingParams{ImageContext: isImageEndpoint(targetURL)}
	// 地址上的模型才是上游实际路由的模型（Gemini 把它放在路径里）。
	urlModel := modelFromURL(targetURL)

	mediaType, _, err := mime.ParseMediaType(contentType)
	if err == nil && strings.EqualFold(mediaType, "multipart/form-data") {
		if multiErr := parseMultipartBilling(contentType, apiFormat, body, &params); multiErr != nil {
			return params, multiErr
		}
	} else {
		var candidateErr error
		params.Qualities, params.ImageContext, candidateErr = jsonBillingCandidates(body, apiFormat, params.ImageContext)
		if candidateErr != nil {
			return params, candidateErr
		}
		params.Model = extractJSONModel(body)
	}

	// 请求体、表单里的模型与地址模型同时存在却不一致，说明请求自相矛盾：
	// 上游按地址路由、计费按请求体，就能「按便宜模型校验、按昂贵模型执行」。
	if urlModel != "" {
		if params.Model != "" && !strings.EqualFold(params.Model, urlModel) {
			return params, fmt.Errorf("%w: 请求体模型 %q 与地址中的模型 %q 不一致", ErrBillingModelConflict, params.Model, urlModel)
		}
		params.Model = urlModel
	}

	// 时长来自请求体、表单字段与地址查询参数，任何一处不一致都拒绝。
	seconds, hasSeconds, secondsErr := extractBillingSeconds(body, targetURL)
	if secondsErr != nil {
		return params, secondsErr
	}
	// multipart 的秒数由表单字段解析，优先级高于 JSON 字段。
	if multiSeconds, multiHas := params.Seconds, params.HasSeconds; multiHas {
		if hasSeconds && multiSeconds != seconds {
			return params, fmt.Errorf("%w: 表单时长 %d 与其它位置声明的时长 %d 不一致", ErrInvalidBillingSeconds, multiSeconds, seconds)
		}
		seconds, hasSeconds = multiSeconds, true
	}
	params.Seconds, params.HasSeconds = seconds, hasSeconds
	return params, nil
}

// isImageEndpoint 只认真正的图片接口，避免由请求体字段猜测上下文。
func isImageEndpoint(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	path := strings.ToLower(parsed.Path)
	return strings.Contains(path, "/images/generations") || strings.Contains(path, "/images/edits")
}

// modelFromURL 从 Gemini 风格的路径里取模型名（/v1beta/models/<model>:generateContent）。
func modelFromURL(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	segments := strings.Split(strings.Trim(parsed.Path, "/"), "/")
	for index, segment := range segments {
		if segment != "models" && segment != "model" {
			continue
		}
		modelIndex := index + 1
		for modelIndex < len(segments) && (segments[modelIndex] == "models" || segments[modelIndex] == "model") {
			modelIndex++
		}
		if modelIndex >= len(segments) {
			return ""
		}
		modelName := segments[modelIndex]
		if colon := strings.Index(modelName, ":"); colon >= 0 {
			modelName = modelName[:colon]
		}
		if decoded, err := url.PathUnescape(modelName); err == nil {
			modelName = decoded
		}
		return strings.TrimSpace(modelName)
	}
	return ""
}

// extractJSONModel 从 JSON 请求体里取 model 字段。
func extractJSONModel(raw []byte) string {
	var payload struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return ""
	}
	return strings.TrimSpace(payload.Model)
}

// extractBillingSeconds 取计费时长，返回是否真正声明了时长。
//
// 时长直接决定扣多少点，因此必须与上游实际执行时长一致：
// 同一请求多个字段声明不同时长、值非法或超上限时一律报错，不能按 1 秒静默通过。
// 没写时长（含显式 0/null）时按 1 秒兜底，避免按秒计费变成 0 元。
func extractBillingSeconds(raw []byte, targetURL string) (int64, bool, error) {
	values := make([]int64, 0, 5)
	// 地址查询参数里的 seconds 同样会传给上游，必须参与一致性校验。
	if queryRaw := strings.TrimSpace(querySecondsRaw(targetURL)); queryRaw != "" {
		parsed, err := parseBillingSecondsValue(queryRaw)
		if err != nil {
			return 0, false, fmt.Errorf("%w: 地址查询参数 seconds %s", ErrInvalidBillingSeconds, err.Error())
		}
		values = append(values, parsed)
	}
	if len(raw) > 0 {
		var payload struct {
			Seconds    json.RawMessage `json:"seconds"`
			Duration   json.RawMessage `json:"duration"`
			Parameters struct {
				DurationSeconds json.RawMessage `json:"durationSeconds"`
				Duration        json.RawMessage `json:"duration"`
			} `json:"parameters"`
		}
		if err := json.Unmarshal(raw, &payload); err == nil {
			for _, value := range []json.RawMessage{payload.Seconds, payload.Duration, payload.Parameters.DurationSeconds, payload.Parameters.Duration} {
				text := strings.Trim(strings.TrimSpace(string(value)), `"`)
				if text == "" || text == "null" {
					continue
				}
				parsed, err := parseBillingSecondsValue(text)
				if err != nil {
					return 0, false, fmt.Errorf("%w: 请求体时长 %s", ErrInvalidBillingSeconds, err.Error())
				}
				values = append(values, parsed)
			}
		}
	}
	if len(values) == 0 {
		return 1, false, nil
	}
	for _, value := range values[1:] {
		if value != values[0] {
			return 0, false, fmt.Errorf("%w: seconds、duration 等时长字段声明不一致（%v）", ErrInvalidBillingSeconds, values)
		}
	}
	return values[0], true, nil
}

// querySecondsRaw 取目标地址上的 seconds 查询参数。
func querySecondsRaw(targetURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return ""
	}
	return parsed.Query().Get("seconds")
}

// parseBillingSecondsValue 解析秒数：必须是 1 到上限之间的整数，否则报错。
func parseBillingSecondsValue(value string) (int64, error) {
	parsed, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
	if err != nil {
		return 0, errors.New("不是有效的整数")
	}
	if parsed < 1 || parsed > maxBillingSeconds {
		return 0, fmt.Errorf("超出 %d-%d 秒的范围", 1, maxBillingSeconds)
	}
	return parsed, nil
}

// jsonBillingCandidates 从 JSON 请求体里取清晰度/质量候选。
//
// 同时返回修正后的图片计价上下文：Gemini 的 imageConfig.imageSize 是真实的图片
// 档位来源，命中它就必须按图片计价，不能只看 URL 是否像图片接口，
// 否则正常的高清出图会落到基础价而不是「清晰度|质量」档位价。
func jsonBillingCandidates(raw []byte, apiFormat string, imageContext bool) ([]string, bool, error) {
	if len(raw) == 0 {
		return nil, imageContext, nil
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, imageContext, nil
	}
	// 只有渠道协议确实是 Gemini 时，generationConfig.imageConfig.imageSize 才是实际生效字段。
	if strings.EqualFold(apiFormat, "gemini") {
		if generationConfig, ok := payload["generationConfig"].(map[string]any); ok {
			if imageConfig, ok := generationConfig["imageConfig"].(map[string]any); ok {
				if imageSize, ok := imageConfig["imageSize"].(string); ok && strings.TrimSpace(imageSize) != "" {
					return billingCandidates([]string{imageSize}, nil, true), true, nil
				}
			}
		}
	}
	resolutions := make([]string, 0, 4)
	qualities := make([]string, 0, 2)
	addString := func(target *[]string, value any) {
		switch typed := value.(type) {
		case string:
			if text := strings.TrimSpace(typed); text != "" {
				*target = append(*target, text)
			}
		case float64:
			*target = append(*target, strconv.FormatFloat(typed, 'f', -1, 64))
		}
	}
	for _, key := range []string{"resolution", "vquality", "size"} {
		addString(&resolutions, payload[key])
	}
	addString(&qualities, payload["quality"])
	if parameters, ok := payload["parameters"].(map[string]any); ok {
		for _, key := range []string{"resolution", "vquality", "size"} {
			addString(&resolutions, parameters[key])
		}
		addString(&qualities, parameters["quality"])
	}
	return billingCandidates(resolutions, qualities, imageContext), imageContext, nil
}

// billingCandidates 把清晰度与质量展开成计价候选；图片额外展开「清晰度|质量」组合。
func billingCandidates(resolutions, qualities []string, imageContext bool) []string {
	candidates := make([]string, 0, len(resolutions)+len(qualities)+len(resolutions)*5)
	candidates = append(candidates, resolutions...)
	candidates = append(candidates, qualities...)
	if !imageContext {
		return candidates
	}
	for _, resolution := range resolutions {
		imageResolution := NormalizeImageResolution(resolution)
		if imageResolution == "" {
			continue
		}
		matched := make([]string, 0, len(qualities))
		for _, quality := range qualities {
			if imageQuality := NormalizeImageQuality(quality); imageQuality != "" {
				matched = append(matched, imageQuality)
			}
		}
		// 没有质量字段（Gemini imageSize）时把所有档位都作为候选，计价取最高价，避免少扣。
		if len(matched) == 0 {
			matched = ImageQualityKeys()
		}
		for _, quality := range matched {
			candidates = append(candidates, imageResolution+"|"+quality)
		}
	}
	return candidates
}

// parseMultipartBilling 从 multipart 请求体里取 model / 秒数 / 清晰度。
// 图片编辑走 multipart 时模型名只在这里，必须解析出来才能校验「密钥 + 模型」候选。
func parseMultipartBilling(contentType, apiFormat string, body []byte, params *BillingParams) error {
	_, mediaParams, err := mime.ParseMediaType(contentType)
	if err != nil || mediaParams["boundary"] == "" {
		return nil
	}
	reader := multipart.NewReader(bytes.NewReader(body), mediaParams["boundary"])
	resolutions := make([]string, 0, 4)
	qualities := make([]string, 0, 2)
	formModel := ""
	// 重复的 model 字段必须消除歧义：原始 multipart 会原样转发给上游，
	// 上游可能按首值（如 Go 的 FormValue）也可能按末值解析。只要出现多个
	// 不同取值，无论我们取哪个都可能与上游实际执行的模型不同，
	// 从而导致「按便宜模型校验扣费、按昂贵模型执行」。这里见到第二个
	// 不同值就直接拒绝；同值重复可以接受（不会影响任何协议的解释）。
	for {
		part, err := reader.NextPart()
		if err != nil {
			break
		}
		switch part.FormName() {
		case "model":
			value := strings.TrimSpace(readPartText(part, 4096))
			if value == "" {
				continue
			}
			if formModel != "" && !strings.EqualFold(formModel, value) {
				return fmt.Errorf("%w: 表单里出现多个不同的 model 字段（%q 与 %q）", ErrBillingModelConflict, formModel, value)
			}
			formModel = value
		case "seconds", "duration":
			text := strings.TrimSpace(readPartText(part, 64))
			if text == "" {
				continue
			}
			parsed, parseErr := parseBillingSecondsValue(text)
			if parseErr != nil {
				return fmt.Errorf("%w: 表单字段 %s %s", ErrInvalidBillingSeconds, part.FormName(), parseErr.Error())
			}
			if params.HasSeconds && params.Seconds != parsed {
				return fmt.Errorf("%w: 表单里 seconds 与 duration 不一致（%d 与 %d）", ErrInvalidBillingSeconds, params.Seconds, parsed)
			}
			params.Seconds, params.HasSeconds = parsed, true
		case "size", "resolution", "vquality":
			if text := strings.TrimSpace(readPartText(part, 4096)); text != "" {
				resolutions = append(resolutions, text)
			}
		case "quality":
			if text := strings.TrimSpace(readPartText(part, 4096)); text != "" {
				qualities = append(qualities, text)
			}
		}
	}
	if formModel != "" {
		params.Model = formModel
	}
	params.Qualities = billingCandidates(resolutions, qualities, params.ImageContext)
	return nil
}

// readPartText 读取 multipart 文本字段，超长直接截断（这些字段都是短值）。
func readPartText(part io.Reader, limit int64) string {
	data, _ := io.ReadAll(io.LimitReader(part, limit))
	return string(data)
}
