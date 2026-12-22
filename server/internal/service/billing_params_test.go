package service

import (
	"bytes"
	"errors"
	"mime/multipart"
	"strings"
	"testing"
)

// 计费参数全部由服务端从请求体解析，不能信任前端传值。
// 这些测试覆盖「伪造请求体试图少扣点数」的场景。

// mustParse 是测试辅助：默认要求解析成功，失败直接中止用例。
func mustParse(t *testing.T, targetURL, contentType, apiFormat string, body []byte) BillingParams {
	t.Helper()
	params, err := ParseBillingParams(targetURL, contentType, apiFormat, body)
	if err != nil {
		t.Fatalf("解析计费参数不应失败: %v", err)
	}
	return params
}

func TestParseBillingParamsMissingSeconds(t *testing.T) {
	// body 里不写 seconds：视频按秒计费时不能变成 0 元，必须兜底成 1 秒。
	for _, body := range []string{
		`{"prompt":"a cat"}`,
		`{"prompt":"a cat","seconds":null}`,
	} {
		params := mustParse(t, "https://example.test/v1/videos", "application/json", "openai", []byte(body))
		if params.Seconds < 1 {
			t.Fatalf("body=%s 解析出的秒数 %d 应至少为 1，否则视频可以 0 元生成", body, params.Seconds)
		}
	}
}

func TestParseBillingParamsInvalidSecondsRejected(t *testing.T) {
	// 非法、超限、冲突的时长必须报错，不能静默退回 1 秒：
	// 静默兜底会让上游按 30 秒出片、却只按 1 秒扣费。
	cases := map[string]string{
		"0 秒":           `{"seconds":0}`,
		"负数":            `{"seconds":-5}`,
		"字符串 0":         `{"seconds":"0"}`,
		"超上限":           `{"duration":3601}`,
		"非数字":           `{"seconds":"abc"}`,
		"seconds 冲突":    `{"seconds":"1","duration":30}`,
		"parameters 冲突": `{"seconds":8,"parameters":{"duration":30}}`,
	}
	for name, body := range cases {
		if _, err := ParseBillingParams("https://example.test/v1/videos", "application/json", "openai", []byte(body)); err == nil {
			t.Fatalf("%s: 应拒绝非法/冲突时长，body=%s", name, body)
		}
	}
}

func TestParseBillingParamsQuerySecondsConflict(t *testing.T) {
	// 地址查询参数里的 seconds 也会传给上游，必须参与一致性校验。
	params, err := ParseBillingParams("https://example.test/v1/videos?seconds=30", "application/json", "openai", nil)
	if err != nil {
		t.Fatalf("只有 URL 声明时长时应解析成功: %v", err)
	}
	if params.Seconds != 30 || !params.HasSeconds {
		t.Fatalf("应采信 URL 上的 30 秒，实际 %d/%v", params.Seconds, params.HasSeconds)
	}
	if _, err := ParseBillingParams("https://example.test/v1/videos?seconds=30", "application/json", "openai", []byte(`{"seconds":8}`)); err == nil {
		t.Fatal("URL 与请求体时长不一致时应拒绝")
	}
}

func TestParseBillingParamsSecondsSources(t *testing.T) {
	// 不同协议把时长放在不同字段，都要能取到。
	cases := map[string]struct {
		body string
		want int64
	}{
		"顶层 seconds":                 {`{"seconds":12}`, 12},
		"顶层 duration":                {`{"duration":7}`, 7},
		"parameters.durationSeconds": {`{"parameters":{"durationSeconds":9}}`, 9},
		"parameters.duration":        {`{"parameters":{"duration":11}}`, 11},
		"字符串形式的秒数":                   {`{"seconds":"15"}`, 15},
		"多处一致声明":                     {`{"seconds":6,"duration":"6"}`, 6},
	}
	for name, tc := range cases {
		params := mustParse(t, "https://example.test/v1/videos", "application/json", "openai", []byte(tc.body))
		if params.Seconds != tc.want {
			t.Fatalf("%s: 期望 %d 秒，实际 %d", name, tc.want, params.Seconds)
		}
	}
}

func TestParseBillingParamsEmptyOrNonObjectBody(t *testing.T) {
	// 空请求体、空对象、合法 JSON 数组仍可解析（按默认 1 秒兜底，不能解析出 0）。
	for _, body := range [][]byte{nil, {}, []byte("[1,2,3]")} {
		params := mustParse(t, "https://example.test/v1/videos", "application/json", "openai", body)
		if params.Seconds < 1 {
			t.Fatalf("非法 body 解析出的秒数 %d 应至少为 1", params.Seconds)
		}
	}
}

func TestParseBillingParamsRejectsMalformedJSON(t *testing.T) {
	// 声明为 JSON 但语法不合法的请求体不能静默回退到 1 秒；否则上游若宽松解析会少扣。
	for _, body := range []string{"not-json", `{"seconds":30,}`, `{"seconds":30} garbage`} {
		_, err := ParseBillingParams("https://example.test/v1/videos", "application/json", "openai", []byte(body))
		if !errors.Is(err, ErrBillingJSONSyntax) {
			t.Fatalf("非法 JSON %q 应返回 ErrBillingJSONSyntax，实际 %v", body, err)
		}
	}
}

func TestParseBillingParamsImageQualitiesNotForged(t *testing.T) {
	// 图片没有 quality 字段时，必须把所有质量档位作为候选（计价取最高价），
	// 否则前端只要省略 quality 就能按最低价扣点。
	params := mustParse(t, "https://example.test/v1/images/generations", "application/json", "openai",
		[]byte(`{"model":"gpt-image-2","size":"1024x1024","prompt":"x"}`))
	if !params.ImageContext {
		t.Fatal("图片接口应识别为 imageContext")
	}
	if len(params.Qualities) == 0 {
		t.Fatal("缺少 quality 时也必须产出计价候选，避免被省略字段压低价格")
	}
	// 必须存在「清晰度|质量」组合候选，说明质量档位被展开了（而不是只有原始清晰度串）。
	combined := 0
	for _, candidate := range params.Qualities {
		if strings.ContainsRune(candidate, '|') {
			combined++
		}
	}
	if combined == 0 {
		t.Fatalf("应展开出「清晰度|质量」组合候选，实际只有 %v", params.Qualities)
	}
	// 展开的质量档位应覆盖全部内置档位，这样计价才能取到最高价。
	for _, quality := range ImageQualityKeys() {
		found := false
		for _, candidate := range params.Qualities {
			if strings.HasSuffix(candidate, "|"+quality) {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("质量档位 %q 未出现在候选 %v 中", quality, params.Qualities)
		}
	}
}

func TestParseBillingParamsNonImageKeepsRawQualities(t *testing.T) {
	// 非图片接口不展开组合，只保留原始清晰度/质量，避免把视频也按图片档位计价。
	params := mustParse(t, "https://example.test/v1/videos", "application/json", "openai",
		[]byte(`{"resolution":"720p","quality":"standard"}`))
	if params.ImageContext {
		t.Fatal("视频接口不应识别为 imageContext")
	}
	if len(params.Qualities) != 2 {
		t.Fatalf("应保留 resolution 与 quality 两个候选，实际 %v", params.Qualities)
	}
}

func TestParseBillingParamsGeminiImageSize(t *testing.T) {
	// 只有渠道协议确实是 gemini 时，imageConfig.imageSize 才生效。
	body := []byte(`{"generationConfig":{"imageConfig":{"imageSize":"4K"}}}`)
	gemini := mustParse(t, "https://example.test/v1beta/models/gemini:generateContent", "application/json", "gemini", body)
	if len(gemini.Qualities) == 0 {
		t.Fatal("Gemini 渠道应识别 imageConfig.imageSize")
	}
	// imageSize 是真实的图片档位来源，必须同时把计价上下文标成图片，
	// 否则计价函数会跳过「清晰度|质量」档位价，退回基础价少扣。
	if !gemini.ImageContext {
		t.Fatal("Gemini imageSize 命中时应同时标记图片计价上下文，否则高清出图少扣费")
	}
	hasCombined := false
	for _, candidate := range gemini.Qualities {
		if strings.HasPrefix(candidate, "4K|") {
			hasCombined = true
			break
		}
	}
	if !hasCombined {
		t.Fatalf("4K 应展开出「4K|质量」组合档位，实际 %v", gemini.Qualities)
	}
	// 非 Gemini 渠道忽略该字段，回落到普通字段解析（此处没有，故为空）。
	openai := mustParse(t, "https://example.test/v1beta/models/gemini:generateContent", "application/json", "openai", body)
	if len(openai.Qualities) != 0 {
		t.Fatalf("非 Gemini 渠道不应采信 imageConfig.imageSize，实际 %v", openai.Qualities)
	}
	if openai.ImageContext {
		t.Fatal("非 Gemini 渠道不应因 imageSize 被标成图片计价")
	}
}

func TestParseBillingParamsModelFallback(t *testing.T) {
	// body 里没有 model 时从地址推断，两者都没有则为空（调用方据此判定无候选）。
	withBody := mustParse(t, "https://example.test/v1/images/generations", "application/json", "openai",
		[]byte(`{"model":"gpt-image-2"}`))
	if withBody.Model != "gpt-image-2" {
		t.Fatalf("应取 body 里的 model，实际 %q", withBody.Model)
	}
	fromURL := mustParse(t, "https://example.test/v1/models/gpt-image-2/generateContent", "application/json", "gemini",
		[]byte(`{"contents":[]}`))
	if fromURL.Model != "gpt-image-2" {
		t.Fatalf("应从地址推断 model，实际 %q", fromURL.Model)
	}
}

func TestParseBillingParamsModelConflictRejected(t *testing.T) {
	// 地址里的模型才是上游实际路由的模型。请求体另写一个不同模型就是冲突：
	// 否则可以用便宜用户模型通过候选校验，却让上游按地址调用昂贵模型。
	_, err := ParseBillingParams(
		"https://example.test/v1beta/models/expensive-model:generateContent",
		"application/json", "gemini", []byte(`{"model":"cheap-model","contents":[]}`))
	if err == nil {
		t.Fatal("地址模型与请求体模型不一致时必须拒绝")
	}
	if !errors.Is(err, ErrBillingModelConflict) {
		t.Fatalf("错误应可判定为模型冲突，实际 %v", err)
	}

	// 一致时正常通过，且以地址模型为准。
	params := mustParse(t, "https://example.test/v1beta/models/gpt-image-2:generateContent",
		"application/json", "gemini", []byte(`{"model":"gpt-image-2"}`))
	if params.Model != "gpt-image-2" {
		t.Fatalf("模型一致时应以地址模型为准，实际 %q", params.Model)
	}
}

func TestParseBillingParamsMultipartModelAndSeconds(t *testing.T) {
	// 图片编辑走 multipart 时模型名与秒数只在表单字段里，必须解析出来。
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	_ = writer.WriteField("model", "gpt-image-2")
	_ = writer.WriteField("seconds", "8")
	_ = writer.WriteField("size", "1024x1024")
	_ = writer.Close()

	params := mustParse(t, "https://example.test/v1/images/edits", writer.FormDataContentType(), "openai", buf.Bytes())
	if params.Model != "gpt-image-2" {
		t.Fatalf("multipart 应解析出 model，实际 %q", params.Model)
	}
	if params.Seconds != 8 || !params.HasSeconds {
		t.Fatalf("multipart 应解析出 8 秒并标记 HasSeconds，实际 %d/%v", params.Seconds, params.HasSeconds)
	}
	if len(params.Qualities) == 0 {
		t.Fatal("multipart 图片请求应产出图片计价候选")
	}
}

func TestParseBillingParamsMultipartInvalidSecondsRejected(t *testing.T) {
	// 表单里的非法时长同样不能静默兜底成 1 秒。
	for _, pair := range [][2]string{{"seconds", "3601"}, {"duration", "abc"}} {
		var buf bytes.Buffer
		writer := multipart.NewWriter(&buf)
		_ = writer.WriteField(pair[0], pair[1])
		_ = writer.Close()
		if _, err := ParseBillingParams("https://example.test/v1/images/edits", writer.FormDataContentType(), "openai", buf.Bytes()); err == nil {
			t.Fatalf("表单 %s=%s 应被拒绝", pair[0], pair[1])
		}
	}
	// 表单里两个时长字段互相矛盾也要拒绝。
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	_ = writer.WriteField("seconds", "1")
	_ = writer.WriteField("duration", "30")
	_ = writer.Close()
	if _, err := ParseBillingParams("https://example.test/v1/images/edits", writer.FormDataContentType(), "openai", buf.Bytes()); err == nil {
		t.Fatal("表单 seconds 与 duration 不一致时应拒绝")
	}
}

func TestParseBillingParamsMultipartDuplicateModelRejected(t *testing.T) {
	// 原始 multipart 会原样转发给上游，而不同上游对重复表单字段的取值
	// 语义可能不同（首值 / 末值）。只要出现多个不同 model，无论取哪个
	// 都可能与上游实际执行的模型不同，因此必须直接拒绝。
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	_ = writer.WriteField("model", "expensive-model")
	_ = writer.WriteField("model", "cheap-model")
	_ = writer.Close()
	_, err := ParseBillingParams("https://example.test/v1/images/edits", writer.FormDataContentType(), "openai", buf.Bytes())
	if err == nil {
		t.Fatal("重复且不一致的 model 字段必须拒绝")
	}
	if !errors.Is(err, ErrBillingModelConflict) {
		t.Fatalf("错误应可判定为模型冲突，实际 %v", err)
	}

	// 同值重复不影响任何协议的解释，应接受。
	var same bytes.Buffer
	writer2 := multipart.NewWriter(&same)
	_ = writer2.WriteField("model", "cheap-model")
	_ = writer2.WriteField("model", "cheap-model")
	_ = writer2.Close()
	params, err := ParseBillingParams("https://example.test/v1/images/edits", writer2.FormDataContentType(), "openai", same.Bytes())
	if err != nil {
		t.Fatalf("同值重复的 model 不应被拒绝: %v", err)
	}
	if params.Model != "cheap-model" {
		t.Fatalf("应解析出 cheap-model，实际 %q", params.Model)
	}
}

func TestParseBillingParamsMultipartLargeFieldTruncated(t *testing.T) {
	// 表单字段被截断读取，不能让超长字段拖垮解析。
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	_ = writer.WriteField("model", string(bytes.Repeat([]byte("a"), 5000)))
	_ = writer.Close()

	params := mustParse(t, "https://example.test/v1/images/edits", writer.FormDataContentType(), "openai", buf.Bytes())
	if len(params.Model) > 4096 {
		t.Fatalf("model 字段应被截断到 4096 字节以内，实际 %d", len(params.Model))
	}
}
