package mediapayload

import (
	"fmt"
	"testing"
)

func TestCaptureTaskMidjourneyNative(t *testing.T) {
	payload := []byte(`{"id":"task_example123","model":"midjourney","status":"NOT_START","data":[],"actions":[]}`)
	cases := map[string]string{
		"https://anymodelx.com/v1/midjourney/tasks":                "https://anymodelx.com/v1/midjourney/tasks/task_example123?split=1",
		"https://anymodelx.com/v1/midjourney/tasks/task_1/actions": "https://anymodelx.com/v1/midjourney/tasks/task_example123?split=1",
		"https://sub.example.com/prefix/v1/midjourney/tasks":       "https://sub.example.com/prefix/v1/midjourney/tasks/task_example123?split=1",
	}
	for target, want := range cases {
		taskID, pollURL := CaptureTask(target, payload)
		if taskID != "task_example123" {
			t.Fatalf("%s: 任务号 = %q", target, taskID)
		}
		if pollURL != want {
			t.Fatalf("%s: 轮询地址 = %q，期望 %q", target, pollURL, want)
		}
	}
}

func TestMidjourneyNativeStatusGroups(t *testing.T) {
	cases := map[string]string{
		"NOT_START":       "pending",
		"SUBMITTED":       "pending",
		"QUEUED":          "pending",
		"IN_PROGRESS":     "pending",
		"SUCCESS":         "succeeded",
		"FAILURE":         "failed",
		"REQUIRES_REVIEW": "review",
	}
	for status, want := range cases {
		if got := TaskStatusGroup(FindTaskStatus(map[string]any{"status": status})); got != want {
			t.Fatalf("状态 %q 分组 = %q，期望 %q", status, got, want)
		}
	}
}

func TestMidjourneyNativeActions(t *testing.T) {
	payload := map[string]any{
		"id":     "task_child",
		"status": "SUCCESS",
		"data": []any{
			map[string]any{"url": "https://cdn.example.com/1.png"},
		},
		"actions": []any{
			map[string]any{"id": "MJ::JOB::upsample::1::a1", "label": "U1", "operation": "upsample"},
			map[string]any{"id": "MJ::JOB::high_variation::1::a1", "label": "Vary (Strong)", "operation": "high_variation"},
			map[string]any{"id": "MJ::JOB::upscale::1::a1", "label": "Upscale (2x)", "operation": "upscale"},
			map[string]any{"id": "MJ::JOB::upscale_hd::1::a1", "label": "Upscale (Creative)", "operation": "upscale_hd"},
		},
	}
	taskID, buttons := MidjourneyNativeActions(payload)
	if taskID != "task_child" {
		t.Fatalf("任务号 = %q", taskID)
	}
	if len(buttons) != 3 {
		t.Fatalf("应过滤掉未开放/不可计价的 upscale，实际按钮 = %+v", buttons)
	}
	if buttons[0] != (MidjourneyButton{CustomID: "MJ::JOB::upsample::1::a1", Label: "U1", Operation: "upsample"}) {
		t.Fatalf("按钮[0] = %+v", buttons[0])
	}
	if buttons[1].Operation != "variation" {
		t.Fatalf("high_variation 应归一为 variation，实际 %+v", buttons[1])
	}
	if buttons[2].Operation != "upscale_hd" {
		t.Fatalf("按钮[2] = %+v", buttons[2])
	}
	urls := FindResultURLs(payload)
	if len(urls) != 1 || urls[0] != "https://cdn.example.com/1.png" {
		t.Fatalf("data[].url 解析 = %v", urls)
	}
}

func TestMidjourneyNativeActionsV9WithoutButtons(t *testing.T) {
	payload := map[string]any{"id": "task_v9", "status": "SUCCESS", "data": []any{map[string]any{"url": "https://cdn.example.com/v9.png"}}}
	taskID, buttons := MidjourneyNativeActions(payload)
	if taskID != "task_v9" || len(buttons) != 0 {
		t.Fatalf("V9 无动作按钮 = taskID %q buttons %v", taskID, buttons)
	}
}

func TestMidjourneyNativeActionsRejectsOperationMismatch(t *testing.T) {
	payload := map[string]any{
		"id":     "task_mismatch",
		"status": "SUCCESS",
		"actions": []any{
			// 冲突：upscale_hd 被标成便宜的 upsample。
			map[string]any{"id": "MJ::JOB::upscale_hd::1::a", "label": "Creative", "operation": "upsample"},
			// 冲突：upsample 被标成贵的 upscale_hd。
			map[string]any{"id": "MJ::JOB::upsample::1::b", "label": "U1", "operation": "upscale_hd"},
			// 无法识别动作的 customId，不能只信 operation。
			map[string]any{"id": "MJ::JOB::mystery::1::c", "label": "Mystery", "operation": "upsample"},
			// 合法按钮应保留。
			map[string]any{"id": "MJ::JOB::upsample::2::d", "label": "U2", "operation": "upsample"},
			map[string]any{"id": "MJ::JOB::pan_left::1::e", "label": "⬅️", "operation": "pan"},
			map[string]any{"id": "MJ::JOB::zoom::1::f", "label": "Zoom", "operation": "zoom"},
			map[string]any{"id": "MJ::Outpaint::50::1::g", "label": "Zoom Out", "operation": "zoom"},
		},
	}
	_, buttons := MidjourneyNativeActions(payload)
	if len(buttons) != 4 {
		t.Fatalf("冲突/未知按钮应被丢弃，只保留 4 个合法按钮，实际 %+v", buttons)
	}
	if buttons[0].CustomID != "MJ::JOB::upsample::2::d" || buttons[1].Operation != "pan" || buttons[2].Operation != "zoom" || buttons[3].Operation != "zoom" {
		t.Fatalf("合法按钮映射 = %+v", buttons)
	}
}

func TestNativeOperationFromCustomID(t *testing.T) {
	cases := map[string]string{
		"MJ::JOB::upsample::1::a":       "upsample",
		"MJ::JOB::variation::2::a":      "variation",
		"MJ::JOB::high_variation::1::a": "variation",
		"MJ::JOB::low_variation::1::a":  "variation",
		"MJ::JOB::reroll::0::a":         "reroll",
		"MJ::JOB::pan_left::1::a":       "pan",
		"MJ::JOB::pan_down::1::a":       "pan",
		"MJ::JOB::zoom::1::a":           "zoom",
		"MJ::Outpaint::50::1::a":        "zoom",
		"MJ::JOB::upscale_hd::1::a":     "upscale_hd",
		// Midjourney v6/v7/v8.1 高级放大（Subtle/Creative）的真实 customId 变体。
		"MJ::JOB::upsample_v7_2x_subtle::1::a":   "upscale_hd",
		"MJ::JOB::upsample_v7_2x_creative::1::a": "upscale_hd",
		"MJ::JOB::upsample_v6_2x_subtle::1::a":   "upscale_hd",
		// taskId 里随机出现 upsample/creative 等词不能改变动作识别（只看动作段）。
		"MJ::JOB::upsample::1::task_creative_abc::amx1_0":  "upsample",
		"MJ::JOB::variation::1::task_upsample_abc::amx1_0": "variation",
		"MJ::JOB::reroll::0::task_subtle_abc::amx1_0":      "reroll",
		"MJ::JOB::upscale::1::a":                           "",
		"MJ::JOB::mystery::1::a":                           "",
		"":                                                 "",
	}
	for customID, want := range cases {
		if got := NativeOperationFromCustomID(customID); got != want {
			t.Fatalf("NativeOperationFromCustomID(%q) = %q，期望 %q", customID, got, want)
		}
	}
}

func TestNativeOperationForButtonLabelFallback(t *testing.T) {
	cases := []struct {
		customID string
		label    string
		want     string
	}{
		{"opaque-id", "U1", "upsample"},
		{"opaque-id", "V2", "variation"},
		{"opaque-id", "重新生成", "reroll"},
		{"opaque-id", "Upscale (Creative)", "upscale_hd"},
		{"opaque-id", "Upscale (Subtle)", "upscale_hd"},
		{"opaque-id", "⬅️", "pan"},
		{"opaque-id", "Zoom Out 2x", "zoom"},
		{"opaque-id", "Vary (Strong)", "variation"},
		{"opaque-id", "Mystery", ""},
		// customId 可识别时以 customId 为准，不会被文案覆盖。
		{"MJ::JOB::upsample::1::a", "Upscale (Creative)", "upsample"},
	}
	for _, tc := range cases {
		if got := NativeOperationForButton(tc.customID, tc.label); got != tc.want {
			t.Fatalf("NativeOperationForButton(%q, %q) = %q，期望 %q", tc.customID, tc.label, got, tc.want)
		}
	}
}

// 真实 AnyModelX V8.2 四宫格响应（2026-12-22 本地任务记录）的按钮格式：
// customId 带 `::amx1_N` 后缀；U1-U4 / 重新生成 / V1-V4 共 9 个按钮。
// 该用例锁定真实格式可被解析，避免本地二次校验误伤标准 U/V/重抽按钮。
func TestMidjourneyNativeActionsAcceptsRealAnymodelxV82Buttons(t *testing.T) {
	taskID := "task_wrsLafqOkI6YqVZJq02aWZv7GlP5tA3Y"
	payload := map[string]any{
		"id":     taskID,
		"status": "SUCCESS",
		"actions": []any{
			map[string]any{"id": "MJ::JOB::upsample::1::" + taskID + "::amx1_0", "label": "U1", "operation": "upsample"},
			map[string]any{"id": "MJ::JOB::upsample::2::" + taskID + "::amx1_1", "label": "U2", "operation": "upsample"},
			map[string]any{"id": "MJ::JOB::upsample::3::" + taskID + "::amx1_2", "label": "U3", "operation": "upsample"},
			map[string]any{"id": "MJ::JOB::upsample::4::" + taskID + "::amx1_3", "label": "U4", "operation": "upsample"},
			map[string]any{"id": "MJ::JOB::reroll::0::" + taskID + "::amx1_4", "label": "重新生成", "operation": "reroll"},
			map[string]any{"id": "MJ::JOB::variation::1::" + taskID + "::amx1_5", "label": "V1", "operation": "variation"},
			map[string]any{"id": "MJ::JOB::variation::2::" + taskID + "::amx1_6", "label": "V2", "operation": "variation"},
			map[string]any{"id": "MJ::JOB::variation::3::" + taskID + "::amx1_7", "label": "V3", "operation": "variation"},
			map[string]any{"id": "MJ::JOB::variation::4::" + taskID + "::amx1_8", "label": "V4", "operation": "variation"},
		},
	}
	_, buttons := MidjourneyNativeActions(payload)
	if len(buttons) != 9 {
		t.Fatalf("真实 V8.2 按钮应全部识别，实际 %d 个: %+v", len(buttons), buttons)
	}
	wantOps := []string{"upsample", "upsample", "upsample", "upsample", "reroll", "variation", "variation", "variation", "variation"}
	for i, want := range wantOps {
		if buttons[i].Operation != want || buttons[i].CustomID == "" || buttons[i].Label == "" {
			t.Fatalf("按钮[%d] = %+v，期望 operation=%s", i, buttons[i], want)
		}
	}
	if buttons[0].CustomID != "MJ::JOB::upsample::1::"+taskID+"::amx1_0" || buttons[4].Label != "重新生成" {
		t.Fatalf("真实 customId/label 不应被改写: %+v", buttons)
	}
}

// 高级放大（Subtle/Creative）的 Midjourney v6/v7 真实 customId 是
// `MJ::JOB::upsample_v7_2x_subtle::...` / `..._creative::...`，不能因为包含 upsample 就被当成 U1。
func TestMidjourneyNativeActionsAcceptsHDUpscaleCustomIDVariants(t *testing.T) {
	payload := map[string]any{
		"id": "task_hd", "status": "SUCCESS",
		"actions": []any{
			map[string]any{"id": "MJ::JOB::upsample_v7_2x_subtle::1::hash::amx1_0", "label": "Subtle", "operation": "upscale_hd"},
			map[string]any{"id": "MJ::JOB::upsample_v7_2x_creative::1::hash::amx1_1", "label": "Creative", "operation": "upscale_hd"},
			map[string]any{"id": "MJ::JOB::upsample::1::hash::amx1_2", "label": "U1", "operation": "upsample"},
		},
	}
	_, buttons := MidjourneyNativeActions(payload)
	if len(buttons) != 3 {
		t.Fatalf("高级放大与 U1 应共存，实际 %d 个: %+v", len(buttons), buttons)
	}
	if buttons[0].Operation != "upscale_hd" || buttons[1].Operation != "upscale_hd" || buttons[2].Operation != "upsample" {
		t.Fatalf("operation 识别错误: %+v", buttons)
	}
}

func TestMidjourneyNativeActionsReadsStoredButtonsForRestore(t *testing.T) {
	// 重启补结算时 result.Raw 是已落库的 {taskId, buttons}，没有 actions 字段。
	stored := map[string]any{
		"taskId": "task_1",
		"buttons": []any{
			map[string]any{"customId": "MJ::JOB::upsample::1::a", "label": "U1", "operation": "upsample"},
			map[string]any{"customId": "MJ::JOB::upscale_hd::1::b", "label": "Creative", "operation": "upscale_hd"},
		},
	}
	taskID, buttons := MidjourneyNativeActions(stored)
	if taskID != "task_1" || len(buttons) != 2 || buttons[0].Operation != "upsample" || buttons[1].Operation != "upscale_hd" {
		t.Fatalf("读回已落库按钮 = taskID %q buttons %+v", taskID, buttons)
	}
}

func TestFindGridURL(t *testing.T) {
	payload := map[string]any{
		"id":           "task_1",
		"data":         []any{map[string]any{"url": "https://cdn.example.com/1.png"}},
		"gridImageUrl": "https://cdn.example.com/grid.png",
	}
	if got := FindGridURL(payload); got != "https://cdn.example.com/grid.png" {
		t.Fatalf("四宫格地址 = %q", got)
	}
	if got := FindGridURL(map[string]any{"id": "task_2"}); got != "" {
		t.Fatalf("无四宫格时应返回空，实际 %q", got)
	}
}

func TestV9ActionsAndDraftResults(t *testing.T) {
	payload := map[string]any{
		"id": "task_v9", "status": "SUCCESS",
		"actions": []any{
			map[string]any{"id": "MJ::JOB::upscale_4k::1::a", "label": "4K Upscale", "operation": "upscale_4k"},
			map[string]any{"id": "MJ::JOB::enhance::2::a", "label": "Enhance", "operation": "enhance"},
			map[string]any{"id": "MJ::JOB::upscale_4k::2::a", "label": "U2", "operation": "upsample"},
		},
	}
	_, buttons := MidjourneyNativeActions(payload)
	if len(buttons) != 2 || buttons[0].Operation != "upscale_4k" || buttons[1].Operation != "enhance" {
		t.Fatalf("buttons = %+v", buttons)
	}
	previews := make([]any, 24)
	for i := range previews {
		previews[i] = map[string]any{"url": fmt.Sprintf("https://example.test/draft-%d.png", i+1)}
	}
	payload["data"] = previews
	if got := FindResultURLs(payload); len(got) != 24 || got[23] != "https://example.test/draft-24.png" {
		t.Fatalf("draft results = %v", got)
	}
}
