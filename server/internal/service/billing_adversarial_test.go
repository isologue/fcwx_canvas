package service

import (
	"bytes"
	"encoding/json"
	"errors"
	"mime/multipart"
	"strings"
	"testing"

	"github.com/isologue/fcwx/server/internal/mediapayload"
)

// 这一份是「对抗性输入」的集中契约。
//
// 三轮外部复核都在同一类地方找出问题：我修了正常输入的处理，但畸形输入
// （重复字段、只回部分产物、非法时长、模型与地址不一致）仍能绕过校验。
// 这些用例的共同点是「上游拿到的字节」与「我们用来扣费的解析结果」必须一致——
// 只要两者可能分歧，就必须拒绝，而不是选一个看起来合理的值。
//
// 新增计费相关字段或解析分支时，应当往这张表里补一行。

// billingRejectCase 是一个「必须被拒绝」的畸形请求。
type billingRejectCase struct {
	name        string
	targetURL   string
	contentType string
	apiFormat   string
	body        []byte
	// wantErr 用于区分冲突类与时长类：两者都拒绝，但错误应可辨别。
	wantConflict bool
	wantSeconds  bool
}

// billingAcceptCase 是一个「允许通过」的请求，用来确认收紧校验没有误伤正常调用。
type billingAcceptCase struct {
	name         string
	targetURL    string
	contentType  string
	apiFormat    string
	body         []byte
	wantModel    string
	wantSeconds  int64
	hasSeconds   bool
	wantImageCtx bool
}

func jsonBody(t *testing.T, value any) []byte {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("序列化失败: %v", err)
	}
	return raw
}

func multipartBody(t *testing.T, fields ...[2]string) (string, []byte) {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	for _, field := range fields {
		if err := writer.WriteField(field[0], field[1]); err != nil {
			t.Fatalf("写表单字段失败: %v", err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("关闭表单失败: %v", err)
	}
	return writer.FormDataContentType(), buf.Bytes()
}

// 所有畸形输入都必须被拒绝，且拒绝原因可辨别（不是笼统的 400）。
func TestBillingRejectsAmbiguousInputs(t *testing.T) {
	editURL := "https://upstream.test/v1/images/edits"
	genURL := "https://upstream.test/v1/images/generations"
	videoURL := "https://upstream.test/v1/videos"

	dupModelCT, dupModelBody := multipartBody(t,
		[2]string{"model", "expensive-model"},
		[2]string{"model", "cheap-model"},
		[2]string{"prompt", "cat"},
	)

	// contentType 与 body 必须来自同一次构造：boundary 不同会让解析静默跳过。
	badSecondsCT, badSecondsBody := multipartBody(t, [2]string{"seconds", "abc"})
	conflictSecondsCT, conflictSecondsBody := multipartBody(t,
		[2]string{"seconds", "1"},
		[2]string{"duration", "30"},
	)

	cases := []billingRejectCase{
		// contentType 与 body 必须来自同一次构造：boundary 不同会让解析静默跳过。
		{
			name:         "multipart 重复且不一致的 model",
			targetURL:    editURL,
			contentType:  dupModelCT,
			apiFormat:    "openai",
			body:         dupModelBody,
			wantConflict: true,
		},
		{
			name:        "multipart 非法时长",
			targetURL:   videoURL,
			contentType: badSecondsCT,
			apiFormat:   "openai",
			body:        badSecondsBody,
			wantSeconds: true,
		},
		{
			name:        "multipart seconds 与 duration 冲突",
			targetURL:   videoURL,
			contentType: conflictSecondsCT,
			apiFormat:   "openai",
			body:        conflictSecondsBody,
			wantSeconds: true,
		},
		{
			name:        "JSON seconds 与 duration 冲突",
			targetURL:   videoURL,
			contentType: "application/json",
			apiFormat:   "openai",
			body:        jsonBody(t, map[string]any{"seconds": 1, "duration": 30}),
			wantSeconds: true,
		},
		{
			name:        "JSON 时长超过上限",
			targetURL:   videoURL,
			contentType: "application/json",
			apiFormat:   "openai",
			body:        jsonBody(t, map[string]any{"duration": 3601}),
			wantSeconds: true,
		},
		{
			name:        "JSON 时长为 0",
			targetURL:   videoURL,
			contentType: "application/json",
			apiFormat:   "openai",
			body:        jsonBody(t, map[string]any{"seconds": 0}),
			wantSeconds: true,
		},
		{
			name:        "JSON 时长为负",
			targetURL:   videoURL,
			contentType: "application/json",
			apiFormat:   "openai",
			body:        jsonBody(t, map[string]any{"seconds": -5}),
			wantSeconds: true,
		},
		{
			name:        "JSON 地址时长与请求体冲突",
			targetURL:   videoURL + "?seconds=30",
			contentType: "application/json",
			apiFormat:   "openai",
			body:        jsonBody(t, map[string]any{"seconds": 8}),
			wantSeconds: true,
		},
		{
			name:         "Gemini 地址模型与请求体模型冲突",
			targetURL:    "https://upstream.test/v1beta/models/expensive-model:generateContent",
			contentType:  "application/json",
			apiFormat:    "gemini",
			body:         jsonBody(t, map[string]any{"model": "cheap-model", "contents": []any{}}),
			wantConflict: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseBillingParams(tc.targetURL, tc.contentType, tc.apiFormat, tc.body)
			if tc.name == "Gemini 模型仅大小写不同视为同一模型" {
				if err != nil {
					t.Fatalf("大小写不同不应拒绝: %v", err)
				}
				return
			}
			if err == nil {
				t.Fatal("畸形输入必须被拒绝，否则上游执行与扣费会脱节")
			}
			if tc.wantConflict && !errors.Is(err, ErrBillingModelConflict) {
				t.Fatalf("应可判定为模型冲突，实际 %v", err)
			}
			if tc.wantSeconds && !errors.Is(err, ErrInvalidBillingSeconds) {
				t.Fatalf("应可判定为时长非法，实际 %v", err)
			}
		})
	}
	_ = genURL
}

// 正常调用不能被收紧的校验误伤。
func TestBillingAcceptsNormalInputs(t *testing.T) {
	genURL := "https://upstream.test/v1/images/generations"
	editURL := "https://upstream.test/v1/images/edits"

	dupSameCT, dupSameBody := multipartBody(t,
		[2]string{"model", "cheap-model"},
		[2]string{"model", "cheap-model"},
		[2]string{"quality", "high"},
	)

	cases := []billingAcceptCase{
		{
			name:      "同值重复 model 允许",
			targetURL: editURL, contentType: dupSameCT, apiFormat: "openai",
			body: dupSameBody, wantModel: "cheap-model",
		},
		{
			name:      "JSON 单一合法时长",
			targetURL: "https://upstream.test/v1/videos", contentType: "application/json", apiFormat: "openai",
			body: jsonBody(t, map[string]any{"seconds": 6}), wantSeconds: 6, hasSeconds: true,
		},
		{
			name:      "地址查询参数提供时长",
			targetURL: "https://upstream.test/v1/videos?seconds=30", contentType: "application/json", apiFormat: "openai",
			body: jsonBody(t, map[string]any{"prompt": "cat"}), wantSeconds: 30, hasSeconds: true,
		},
		{
			name:      "没有时长字段默认 1 秒",
			targetURL: genURL, contentType: "application/json", apiFormat: "openai",
			body: jsonBody(t, map[string]any{"prompt": "cat"}), wantSeconds: 1, hasSeconds: false,
		},
		{
			name:        "Gemini imageSize 必须打开图片计价上下文",
			targetURL:   "https://upstream.test/v1beta/models/gpt-image-2:generateContent",
			contentType: "application/json", apiFormat: "gemini",
			body: jsonBody(t, map[string]any{
				"generationConfig": map[string]any{"imageConfig": map[string]any{"imageSize": "4K"}},
			}),
			wantImageCtx: true,
		},
		{
			name:        "Gemini 地址与请求体模型一致",
			targetURL:   "https://upstream.test/v1beta/models/gpt-image-2:generateContent",
			contentType: "application/json", apiFormat: "gemini",
			body:      jsonBody(t, map[string]any{"model": "gpt-image-2"}),
			wantModel: "gpt-image-2",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParseBillingParams(tc.targetURL, tc.contentType, tc.apiFormat, tc.body)
			if err != nil {
				t.Fatalf("正常输入不应被拒绝: %v", err)
			}
			if tc.wantModel != "" && got.Model != tc.wantModel {
				t.Fatalf("model 期望 %q，实际 %q", tc.wantModel, got.Model)
			}
			if tc.hasSeconds {
				if !got.HasSeconds || got.Seconds != tc.wantSeconds {
					t.Fatalf("时长期望 %d（has=%v），实际 %d（has=%v）", tc.wantSeconds, tc.hasSeconds, got.Seconds, got.HasSeconds)
				}
			}
			if tc.wantImageCtx && !got.ImageContext {
				t.Fatal("imageSize 命中时必须打开图片计价上下文，否则高清档位会退回基础价少扣费")
			}
			if tc.name == "没有时长字段默认 1 秒" {
				if got.Seconds != 1 || got.HasSeconds {
					t.Fatalf("缺省应记为 1 秒且 hasSeconds=false，实际 %d/%v", got.Seconds, got.HasSeconds)
				}
			}
		})
	}
}

// 上游协议层：只回 zip_url 的文件任务不能冒充主文件。
// 这是「产物角色」契约，与上面计费契约同属「解析结果必须与上游语义一致」。
func TestFileArtifactZipOnlyCannotStandInForPrimary(t *testing.T) {
	zipOnly := map[string]any{"result": map[string]any{"zip_url": "https://example.test/a.zip"}}
	entries := mediapayload.FindResultURLsWithRole(zipOnly)
	if len(entries) != 1 || entries[0].Role != "zip" {
		t.Fatalf("只回 zip_url 时应只识别出 zip 角色，实际 %+v", entries)
	}

	// 完全没有主文件角色时，collectFileArtifacts 会拒绝（这里固定判定条件：
	// 必须存在 role=primary 的产物，不能靠下标取第一个）。
	roles := map[string]string{}
	for _, entry := range entries {
		roles[entry.Role] = entry.URL
	}
	if _, ok := roles["primary"]; ok {
		t.Fatal("zip-only 响应不应产出 primary 角色")
	}
	// ZIP 的 MIME 也不能被当成主文件的验收依据。
	if strings.HasPrefix(roles["zip"], "data:") {
		t.Fatal("这里应拿到 http 地址")
	}
}
