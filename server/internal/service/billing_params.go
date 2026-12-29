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
	"sort"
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
	VideoContext bool
	Qualities    []string
}

// maxBillingSeconds 是单次生成允许计费的最大时长（1 小时）。
const maxBillingSeconds int64 = 3600

// ErrBillingModelConflict 表示请求里同时声明了不同的模型，无法确定上游实际调用哪个。
var ErrBillingModelConflict = errors.New("计费模型不合法")

// ErrBillingFieldConflict 表示 JSON 请求体同一计费字段重复出现且取值不一致。
// 原始请求体会原样转发，上游可能按首值或末值解析；有歧义必须拒绝，不能只按最后一次解析扣费。
var ErrBillingFieldConflict = errors.New("计费字段存在冲突")

// ErrBillingJSONSyntax 表示声明为 JSON 的计量请求体语法不合法（无法可靠解析计费字段）。
// 不能对截断/带重复 key 的非法 JSON 走 1 秒等兜底扣费，否则上游若宽松解析就可能少扣。
var ErrBillingJSONSyntax = errors.New("JSON 请求体格式错误")

// billingJSONFieldPaths 是会影响实际生成参数/计费的 JSON 路径（统一小写）。
// 顶层与 parameters 下的同名 billing 字段、Gemini 的 imageSize 都要做重复 key 校验。
var billingJSONFieldPaths = map[string]bool{
	"seconds": true, "duration": true, "durationseconds": true,
	"size": true, "resolution": true, "vquality": true, "quality": true,
	"parameters.seconds": true, "parameters.duration": true, "parameters.durationseconds": true,
	"parameters.size": true, "parameters.resolution": true, "parameters.vquality": true, "parameters.quality": true,
	"generationconfig.imageconfig.imagesize": true,
}

// ValidateBillingJSON 检查 JSON 顶层/parameters/generationConfig 中所有计费相关字段：
//   - 同一路径重复出现且取值不同 → ErrBillingFieldConflict；相同值可接受；
//   - 顶层与 parameters 的分辨率/质量字段取值不一致、或 Gemini imageSize 与其它分辨率字段不一致 → ErrBillingFieldConflict；
//   - JSON 语法不合法/包含多余内容 → ErrBillingJSONSyntax（不再让计费解析回退到默认 1 秒）。
//
// apiFormat 只有是 gemini 时才会把 generationConfig.imageConfig.imageSize 当作生效字段与其它分辨率字段比较。
func ValidateBillingJSON(raw []byte, apiFormat string) error {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	seen := make(map[string]string, 8)
	if err := walkBillingJSONValue(decoder, nil, seen); err != nil {
		if errors.Is(err, ErrBillingFieldConflict) {
			return err
		}
		return fmt.Errorf("%w: %v", ErrBillingJSONSyntax, err)
	}
	// 根值后只能是空白/EOF；`{...} {...}`、`{...} garbage` 等不能漏过。
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		if err != nil {
			return fmt.Errorf("%w: %v", ErrBillingJSONSyntax, err)
		}
		return fmt.Errorf("%w: 请求体包含多余内容", ErrBillingJSONSyntax)
	}
	return validateBillingJSONCrossPaths(seen, apiFormat)
}

// validateBillingJSONCrossPaths 处理同一类计费字段写在顶层与 parameters 两处、值又不一致的歧义。
// 例如顶层 size=2K、parameters.size=1K：之前会取最高价 2K（不会少扣但可能多扣），现在直接拒绝。
func validateBillingJSONCrossPaths(seen map[string]string, apiFormat string) error {
	topRes := billingJSONValueSet(seen, "size", "resolution", "vquality")
	paramRes := billingJSONValueSet(seen, "parameters.size", "parameters.resolution", "parameters.vquality")
	if len(topRes) > 0 && len(paramRes) > 0 && !sameBillingJSONValueSet(topRes, paramRes) {
		return fmt.Errorf("%w: 顶层与 parameters 的分辨率/尺寸字段取值不一致（顶层 %v，parameters %v）",
			ErrBillingFieldConflict, sortedBillingJSONKeys(topRes), sortedBillingJSONKeys(paramRes))
	}
	topQuality := billingJSONValueSet(seen, "quality")
	paramQuality := billingJSONValueSet(seen, "parameters.quality")
	if len(topQuality) > 0 && len(paramQuality) > 0 && !sameBillingJSONValueSet(topQuality, paramQuality) {
		return fmt.Errorf("%w: 顶层与 parameters 的 quality 字段取值不一致（顶层 %v，parameters %v）",
			ErrBillingFieldConflict, sortedBillingJSONKeys(topQuality), sortedBillingJSONKeys(paramQuality))
	}
	if strings.EqualFold(strings.TrimSpace(apiFormat), "gemini") {
		imageSize, hasImageSize := seen["generationconfig.imageconfig.imagesize"]
		if hasImageSize && !isUnsetBillingJSONValue(imageSize) {
			allRes := map[string]bool{}
			for value := range topRes {
				allRes[value] = true
			}
			for value := range paramRes {
				allRes[value] = true
			}
			if len(allRes) > 0 && !(len(allRes) == 1 && allRes[imageSize]) {
				return fmt.Errorf("%w: Gemini imageSize 与其它分辨率字段取值不一致（imageSize %q，其它 %v）",
					ErrBillingFieldConflict, imageSize, sortedBillingJSONKeys(allRes))
			}
		}
	}
	return nil
}

func billingJSONValueSet(seen map[string]string, paths ...string) map[string]bool {
	set := map[string]bool{}
	for _, path := range paths {
		if value, ok := seen[path]; ok && !isUnsetBillingJSONValue(value) {
			set[value] = true
		}
	}
	return set
}

func isUnsetBillingJSONValue(value string) bool {
	return value == "" || value == "null"
}

func sameBillingJSONValueSet(a, b map[string]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for value := range a {
		if !b[value] {
			return false
		}
	}
	return true
}

func sortedBillingJSONKeys(set map[string]bool) []string {
	keys := make([]string, 0, len(set))
	for key := range set {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func walkBillingJSONValue(decoder *json.Decoder, path []string, seen map[string]string) error {
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	delim, isDelim := token.(json.Delim)
	if !isDelim {
		key := strings.Join(path, ".")
		if !billingJSONFieldPaths[key] {
			return nil
		}
		canonical := canonicalBillingJSONValue(key, token)
		if previous, exists := seen[key]; exists && previous != canonical {
			display := strings.NewReplacer(
				"durationseconds", "durationSeconds",
				"generationconfig", "generationConfig",
				"imageconfig", "imageConfig",
				"imagesize", "imageSize",
			).Replace(key)
			return fmt.Errorf("%w: 字段 %s 重复出现且取值不一致（%q 与 %q）", ErrBillingFieldConflict, display, previous, canonical)
		}
		seen[key] = canonical
		return nil
	}
	switch delim {
	case '{':
		for decoder.More() {
			keyToken, err := decoder.Token()
			if err != nil {
				return err
			}
			key, _ := keyToken.(string)
			child := append(append([]string{}, path...), strings.ToLower(strings.TrimSpace(key)))
			if err := walkBillingJSONValue(decoder, child, seen); err != nil {
				return err
			}
		}
		_, err := decoder.Token()
		return err
	case '[':
		// 数组不是计费字段；整体跳过，避免数组内对象被误判为顶层路径。
		for decoder.More() {
			var discard json.RawMessage
			if err := decoder.Decode(&discard); err != nil {
				return err
			}
		}
		_, err := decoder.Token()
		return err
	}
	return nil
}

func canonicalBillingJSONValue(path string, token any) string {
	secondsPath := strings.Contains(path, "duration") || strings.HasSuffix(path, "seconds")
	switch value := token.(type) {
	case nil:
		return "null"
	case string:
		text := strings.TrimSpace(value)
		if secondsPath {
			if parsed, err := strconv.ParseInt(text, 10, 64); err == nil {
				return strconv.FormatInt(parsed, 10)
			}
			return text
		}
		return strings.ToLower(text)
	case json.Number:
		text := value.String()
		if secondsPath {
			if parsed, err := strconv.ParseInt(text, 10, 64); err == nil {
				return strconv.FormatInt(parsed, 10)
			}
			return text
		}
		if parsed, err := value.Float64(); err == nil {
			return strconv.FormatFloat(parsed, 'f', -1, 64)
		}
		return text
	case bool:
		return strconv.FormatBool(value)
	default:
		return fmt.Sprint(value)
	}
}

// ParseBillingParams 从目标地址、Content-Type 与请求体里解析计费线索。
// apiFormat 取渠道密钥的协议，只有真的是 Gemini 渠道时才认 imageSize。
//
// 时长、模型这类直接影响扣点的字段非法或不一致时返回错误，不能静默兜底：
// 兜底成 1 秒会让上游按 30 秒出片却只扣 1 秒，采信请求体模型会让
// 用户模型候选校验与实际调用的模型脱节。调用方应据此拒绝请求。
func ParseBillingParams(targetURL, contentType, apiFormat string, body []byte) (BillingParams, error) {
	params := BillingParams{ImageContext: isImageEndpoint(targetURL), VideoContext: IsVideoGenerationURL(targetURL)}
	// Grok 的 resolution/quality 省略或 auto 时，上游按文档默认档位执行
	// （1k；生成 low、编辑 medium）；计费解析使用归一化副本，保证与上游实际档位一致。
	billingBody := body
	if IsGrokFormat(apiFormat) {
		billingBody = normalizeGrokBillingBody(body, IsGrokImageEditURL(targetURL))
	}
	// 地址上的模型才是上游实际路由的模型（Gemini 把它放在路径里）。
	urlModel := modelFromURL(targetURL)

	mediaType, _, err := mime.ParseMediaType(contentType)
	if err == nil && strings.EqualFold(mediaType, "multipart/form-data") {
		if multiErr := parseMultipartBilling(contentType, apiFormat, body, &params); multiErr != nil {
			return params, multiErr
		}
	} else {
		// 重复字段冲突校验仍用原始请求体，避免归一化副本合并重复 key 后掩盖冲突。
		if err := ValidateBillingJSON(body, apiFormat); err != nil {
			return params, err
		}
		var candidateErr error
		params.Qualities, params.ImageContext, candidateErr = jsonBillingCandidates(billingBody, apiFormat, params.ImageContext)
		if candidateErr != nil {
			return params, candidateErr
		}
		// MJ 动作请求只有 taskId/customId，档位由服务端按源任务提示词计算；
		// 这里清掉请求体里可能被塞进来的 prompt/quality 推导出的候选，避免伪造低档位少扣点。
		if isMidjourneyActionURL(targetURL) || isMidjourneyNativeActionURL(targetURL) {
			params.Qualities = nil
			params.ImageContext = true
		}
		model, modelErr := ExtractJSONModelStrict(body)
		if modelErr != nil {
			return params, modelErr
		}
		params.Model = model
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
	NormalizeMiniMaxVideoTiers(apiFormat, params.ImageContext, params.Qualities)
	return params, nil
}

// NormalizeMiniMaxVideoTiers 只替换 MiniMax 视频预设尺寸。短边不等于档位：
// 例如 1440x1440 是 1080p 而非 2K。保留其余候选，仍由 UserModelUnitPrice 统一选价。
func NormalizeMiniMaxVideoTiers(apiFormat string, imageContext bool, qualities []string) {
	if imageContext || !strings.EqualFold(apiFormat, "minimax") {
		return
	}
	for i, raw := range qualities {
		switch strings.ToLower(strings.TrimSpace(raw)) {
		case "864x480", "480x864", "640x640", "544x800", "800x544", "576x736", "736x576", "992x416":
			qualities[i] = "480p"
		case "1376x768", "768x1376", "1024x1024", "832x1248", "1248x832", "896x1184", "1184x896", "1568x672":
			qualities[i] = "768p"
		case "1920x1088", "1088x1920", "1440x1440", "1184x1760", "1760x1184", "1248x1664", "1664x1248", "2208x960":
			qualities[i] = "1080p"
		}
	}
}

// GenerationCapability 按真实接口及 Gemini 响应模态识别能力，不采信客户端任务 kind。
func GenerationCapability(targetURL string, imageContext bool, bodies ...[]byte) string {
	if imageContext || isImageEndpoint(targetURL) {
		return "image"
	}
	if IsVideoGenerationURL(targetURL) {
		return "video"
	}
	parsed, err := url.Parse(targetURL)
	if err != nil {
		return ""
	}
	path := strings.ToLower(strings.TrimRight(parsed.Path, "/"))
	if len(bodies) > 0 && (strings.HasSuffix(path, ":generatecontent") || strings.HasSuffix(path, ":streamgeneratecontent")) {
		var payload struct {
			GenerationConfig struct {
				ImageConfig        json.RawMessage `json:"imageConfig"`
				ResponseModalities []string        `json:"responseModalities"`
			} `json:"generationConfig"`
		}
		if json.Unmarshal(bodies[0], &payload) == nil {
			if len(payload.GenerationConfig.ImageConfig) > 0 && string(payload.GenerationConfig.ImageConfig) != "null" {
				return "image"
			}
			for _, modality := range payload.GenerationConfig.ResponseModalities {
				if strings.EqualFold(modality, "IMAGE") {
					return "image"
				}
			}
		}
	}
	if strings.HasSuffix(path, "/audio/speech") {
		return "audio"
	}
	for _, kind := range []string{"ppt", "psd", "svg"} {
		if strings.HasSuffix(path, "/"+kind+"/generations") {
			return "file"
		}
	}
	if strings.HasSuffix(path, "/responses") || strings.HasSuffix(path, "/chat/completions") || strings.HasSuffix(path, ":generatecontent") || strings.HasSuffix(path, ":streamgeneratecontent") {
		return "text"
	}
	return ""
}

// IsVideoGenerationURL 只按真实路由识别视频，不采信客户端的任务类型或质量字段。
func IsVideoGenerationURL(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	path := strings.TrimRight(strings.ToLower(parsed.Path), "/")
	return strings.HasSuffix(path, "/videos") || (modelFromURL(targetURL) != "" && strings.HasSuffix(path, ":predictlongrunning"))
}

// isImageEndpoint 只认真正的图片接口，避免由请求体字段猜测上下文。
func isImageEndpoint(targetURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return false
	}
	path := strings.ToLower(parsed.Path)
	if strings.Contains(path, "/images/generations") || strings.Contains(path, "/images/edits") {
		return true
	}
	// Midjourney Proxy 协议：/mj/submit/imagine 与 /mj/submit/action 都是图片生成。
	if strings.Contains(path, "/mj/submit/") {
		return true
	}
	// Midjourney 原生异步协议：/v1/midjourney/tasks（创建）与 /actions（动作）。
	return strings.Contains(path, "/midjourney/tasks")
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
// ExtractJSONModelStrict 取 JSON 顶层的 model 字段，并消除重复 key 的歧义：
// 原始请求体会原样转发，上游可能按首值或末值解析；出现多个不同的 model 值必须拒绝。
// 相同的重复值可接受；空值忽略；非字符串 model 视为冲突；非法 JSON/非对象沿用旧行为返回空。
func ExtractJSONModelStrict(raw []byte) (string, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	token, err := decoder.Token()
	if err != nil {
		return "", nil
	}
	delim, ok := token.(json.Delim)
	if !ok || delim != '{' {
		return "", nil
	}
	model := ""
	for decoder.More() {
		keyToken, err := decoder.Token()
		if err != nil {
			return "", nil
		}
		key, _ := keyToken.(string)
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return "", nil
		}
		if !strings.EqualFold(strings.TrimSpace(key), "model") {
			continue
		}
		var text string
		if err := json.Unmarshal(value, &text); err != nil {
			return "", fmt.Errorf("%w: 请求体里的 model 字段必须是字符串", ErrBillingModelConflict)
		}
		text = strings.TrimSpace(text)
		if text == "" {
			continue
		}
		if model != "" {
			if !strings.EqualFold(model, text) {
				return "", fmt.Errorf("%w: 请求体里出现多个不同的 model 字段（%q 与 %q）", ErrBillingModelConflict, model, text)
			}
			continue
		}
		model = text
	}
	return model, nil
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
	// Midjourney Proxy 协议：档位写在 prompt 的原生参数（--ar/--hd/--q）里。
	if IsMidjourneyIIFormat(apiFormat) {
		if prompt, ok := payload["prompt"].(string); ok && strings.TrimSpace(prompt) != "" {
			return MidjourneyBillingCandidates(prompt), true, nil
		}
	}
	// Midjourney 原生异步协议：只按版本 + --hd 计价；--ar / --q 不影响价格。
	if IsMidjourneyNativeFormat(apiFormat) {
		if prompt, ok := payload["prompt"].(string); ok && strings.TrimSpace(prompt) != "" {
			return MidjourneyNativeBillingCandidates(prompt), true, nil
		}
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
