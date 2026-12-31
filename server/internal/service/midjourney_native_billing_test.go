package service

import (
	"encoding/json"
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
)

func TestMidjourneyNativeBillingCandidates(t *testing.T) {
	cases := map[string]string{
		"a cat":                        "mj:imagine",
		"a cat --ar 21:9 --q 2":        "mj:imagine",
		"a cat --hd":                   "mj:imagine_hd",
		"a cat --sd":                   "mj:imagine",
		"a cat --hd --ar 16:9 --v 8.2": "mj:imagine_hd",
		"a cat --v 9":                  "mj:imagine",
		"a cat --version 9 --hd":       "mj:imagine_hd",
		"a cat --v 9 --thinking":       "mj:imagine_thinking",
		"a cat --v=9 --hd --thinking":  "mj:imagine_hd_thinking",
		"a cat --v 9 --thinking 0":     "mj:imagine",
		"a cat --v 9 --draft":          "mj:imagine_draft",
		"a cat。—VERSION 9—HD":          "mj:imagine_hd",
		"a cat --v=9":                  "mj:imagine",
		"a cat --niji 8 --hd":          "mj:imagine_hd",
	}
	for prompt, want := range cases {
		candidates := MidjourneyNativeBillingCandidates(prompt)
		if len(candidates) != 1 || candidates[0] != want {
			t.Fatalf("prompt %q 候选 = %v，期望 [%s]", prompt, candidates, want)
		}
	}
}

func TestMidjourneyNativePriceFallbackAndOverrides(t *testing.T) {
	item := model.UserModel{
		CreditCost:     100,
		DefaultQuality: "1K|medium",
		PriceTiers: map[string]int64{
			"1K|medium": 100,
			"1K|low":    22,
			"2K|medium": 100,
			"2K|high":   200,
		},
	}
	cases := []struct {
		candidate string
		want      int64
	}{
		{"mj:imagine", 100},
		{"mj:imagine_hd", 200},
		{"mj:upsample", 22},
		{"mj:upscale_hd", 100},
		{"mj:variation", 100},
		{"mj:reroll", 100},
		{"mj:pan", 100},
		{"mj:zoom", 100},
	}
	for _, tc := range cases {
		cost, _ := UserModelUnitPrice(item, []string{tc.candidate}, true)
		if cost != tc.want {
			t.Fatalf("候选 %q 价格 = %d，期望 %d", tc.candidate, cost, tc.want)
		}
	}

	// 显式配置 mj:* 后覆盖档位回退；变体/重抽/平移/外扩沿用 mj:imagine。
	overridden := model.UserModel{
		CreditCost: 100,
		PriceTiers: map[string]int64{
			"1K|medium":     100,
			"1K|low":        22,
			"2K|high":       200,
			"mj:imagine":    111,
			"mj:imagine_hd": 222,
			"mj:upsample":   1,
			"mj:variation":  120,
		},
	}
	for candidate, want := range map[string]int64{
		"mj:imagine":    111,
		"mj:imagine_hd": 222,
		"mj:upsample":   1,
		"mj:variation":  120,
		"mj:reroll":     120,
		"mj:pan":        120,
		"mj:zoom":       120,
		"mj:upscale_hd": 100,
	} {
		cost, _ := UserModelUnitPrice(overridden, []string{candidate}, true)
		if cost != want {
			t.Fatalf("覆盖后 %q 价格 = %d，期望 %d", candidate, cost, want)
		}
	}
}

func TestParseBillingParamsMidjourneyNative(t *testing.T) {
	body := []byte(`{"model":"midjourney","prompt":"a cat --hd --v 8.2","mode":"fast"}`)
	params, err := ParseBillingParams("https://anymodelx.com/v1/midjourney/tasks", "application/json", MidjourneyNativeAPIFormat, body)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if !params.ImageContext {
		t.Fatal("原生生图应识别为图片计价上下文")
	}
	if len(params.Qualities) != 1 || params.Qualities[0] != "mj:imagine_hd" {
		t.Fatalf("原生档位候选 = %v", params.Qualities)
	}

	actionBody := []byte(`{"model":"midjourney","action":"MJ::JOB::upsample::1::a1"}`)
	actionParams, err := ParseBillingParams("https://anymodelx.com/v1/midjourney/tasks/task_1/actions", "application/json", MidjourneyNativeAPIFormat, actionBody)
	if err != nil {
		t.Fatalf("动作解析失败: %v", err)
	}
	if !actionParams.ImageContext || len(actionParams.Qualities) != 0 {
		t.Fatalf("动作请求不应从 body 推导出档位: %+v", actionParams)
	}
}

func TestMidjourneyNativeURLHelpers(t *testing.T) {
	if !IsMidjourneyNativeEndpointURL("https://anymodelx.com/v1/midjourney/tasks") {
		t.Fatal("应识别原生接口")
	}
	if IsMidjourneyNativeEndpointURL("https://anymodelx.com/mj/submit/imagine") {
		t.Fatal("MJ Proxy 不应识别为原生接口")
	}
	if !IsMidjourneyNativeImagineURL("https://anymodelx.com/v1/midjourney/tasks") {
		t.Fatal("应识别原生创建接口")
	}
	if IsMidjourneyNativeImagineURL("https://anymodelx.com/v1/midjourney/tasks/t1/actions") {
		t.Fatal("动作接口不应识别为创建接口")
	}
	if !isMidjourneyNativeActionURL("https://anymodelx.com/v1/midjourney/tasks/t1/actions") {
		t.Fatal("应识别原生动作接口")
	}
	if got := midjourneyNativeActionURLFromSource("https://anymodelx.com/v1/midjourney/tasks", "task_1"); got != "https://anymodelx.com/v1/midjourney/tasks/task_1/actions" {
		t.Fatalf("动作地址 = %q", got)
	}
	if got := midjourneyNativeActionURLFromSource("https://sub.example.com/p/v1/midjourney/tasks/parent/actions", "task_child"); got != "https://sub.example.com/p/v1/midjourney/tasks/task_child/actions" {
		t.Fatalf("带前缀动作地址 = %q", got)
	}
}

func TestNormalizeNativeMidjourneyBodies(t *testing.T) {
	body, prompt, err := normalizeNativeMidjourneyImagineBody([]byte(`{"model":"midjourney","prompt":"a cat --hd","mode":"relax","size":"1024x1024","base64Array":["data:image/png;base64,AAAA"]}`), "fast")
	if err != nil {
		t.Fatalf("规范化失败: %v", err)
	}
	if prompt != "a cat --hd" {
		t.Fatalf("prompt = %q", prompt)
	}
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("解析规范化 body 失败: %v", err)
	}
	if payload["model"] != "midjourney" || payload["mode"] != "fast" || payload["prompt"] != "a cat --hd" {
		t.Fatalf("规范化 body = %v", payload)
	}
	if _, ok := payload["size"]; ok {
		t.Fatalf("不应透传 size: %v", payload)
	}
	if refs, ok := payload["base64Array"].([]any); !ok || len(refs) != 1 {
		t.Fatalf("base64Array 应保留: %v", payload)
	}

	if _, _, err := normalizeNativeMidjourneyImagineBody([]byte(`{"model":"gpt-image-2","prompt":"a cat"}`), "relax"); err == nil {
		t.Fatal("非 midjourney 模型应拒绝")
	}
	if _, _, err := normalizeNativeMidjourneyImagineBody([]byte(`{"prompt":"  "}`), "relax"); err == nil {
		t.Fatal("空提示词应拒绝")
	}

	taskID, actionID, err := parseNativeMidjourneyActionBody([]byte(`{"taskId":"task_p","action":"MJ::JOB::upsample::1::a","model":"midjourney"}`))
	if err != nil || taskID != "task_p" || actionID != "MJ::JOB::upsample::1::a" {
		t.Fatalf("动作 body 解析 = taskID %q action %q err %v", taskID, actionID, err)
	}
	var actionPayload map[string]any
	_ = json.Unmarshal(nativeMidjourneyActionBody(actionID), &actionPayload)
	if actionPayload["model"] != "midjourney" || actionPayload["action"] != actionID {
		t.Fatalf("动作 body 规范化 = %v", actionPayload)
	}
	if _, ok := actionPayload["taskId"]; ok {
		t.Fatalf("上游动作 body 不应带 taskId: %v", actionPayload)
	}
}

func TestMidjourneyNativeActionOperation(t *testing.T) {
	resultJSON := []byte(`{"items":[],"mj":{"taskId":"task_1","buttons":[{"customId":"MJ::JOB::upsample::1::a","label":"U1","operation":"upsample"},{"customId":"MJ::JOB::upscale_hd::1::a","label":"Creative","operation":"upscale_hd"}]}}`)
	if op, ok := midjourneyNativeActionOperation(resultJSON, "MJ::JOB::upsample::1::a"); !ok || op != "upsample" {
		t.Fatalf("U1 operation = %q ok=%v", op, ok)
	}
	if op, ok := midjourneyNativeActionOperation(resultJSON, "MJ::JOB::upscale_hd::1::a"); !ok || op != "upscale_hd" {
		t.Fatalf("Creative operation = %q ok=%v", op, ok)
	}
	if _, ok := midjourneyNativeActionOperation(resultJSON, "MJ::JOB::upsample::9::forged"); ok {
		t.Fatal("不属于源任务的按钮应拒绝")
	}
	if _, ok := midjourneyNativeActionOperation([]byte(`{}`), "MJ::JOB::upsample::1::a"); ok {
		t.Fatal("没有按钮数据时应拒绝")
	}
	// operation 与 customId 冲突（例如 upscale_hd 被标成便宜的 upsample）必须拒绝，不能静默采信。
	mismatch := []byte(`{"items":[],"mj":{"taskId":"task_1","buttons":[{"customId":"MJ::JOB::upscale_hd::1::a","label":"Creative","operation":"upsample"},{"customId":"MJ::JOB::upsample::1::b","label":"U1","operation":"upscale_hd"},{"customId":"MJ::JOB::unknown_op::1::c","label":"X","operation":"upsample"}]}}`)
	for _, customID := range []string{"MJ::JOB::upscale_hd::1::a", "MJ::JOB::upsample::1::b", "MJ::JOB::unknown_op::1::c"} {
		if op, ok := midjourneyNativeActionOperation(mismatch, customID); ok {
			t.Fatalf("%s 的 operation 与 customId 冲突/无法识别，不应通过（实际 %q）", customID, op)
		}
	}
}

func TestResultUpdatesMidjourneyNativeRestoreKeepsButtons(t *testing.T) {
	// 重启补结算时 result.Raw 是已落库的 {taskId, buttons}（没有 actions）：
	// 再次组装结果时必须原样保留按钮，不能清空成 []。
	job := &model.GenerationJob{Kind: model.JobKindImage, TargetURL: "https://anymodelx.com/v1/midjourney/tasks", UpstreamTaskID: "task_1"}
	restoredRaw := map[string]any{
		"taskId":  "task_1",
		"buttons": []any{map[string]any{"customId": "MJ::JOB::upsample::1::a", "label": "U1", "operation": "upsample"}},
	}
	updates := resultUpdates(job, &jobResult{Items: []GenerationJobItem{{StorageKey: "image:a"}}, Raw: restoredRaw})
	raw, ok := updates["result_json"].([]byte)
	if !ok {
		t.Fatalf("result_json 未生成: %#v", updates["result_json"])
	}
	var stored struct {
		MJ struct {
			TaskID  string `json:"taskId"`
			Buttons []struct {
				CustomID  string `json:"customId"`
				Operation string `json:"operation"`
			} `json:"buttons"`
		} `json:"mj"`
	}
	if err := json.Unmarshal(raw, &stored); err != nil {
		t.Fatalf("解析 result_json 失败: %v", err)
	}
	if stored.MJ.TaskID != "task_1" || len(stored.MJ.Buttons) != 1 || stored.MJ.Buttons[0].Operation != "upsample" {
		t.Fatalf("恢复后按钮被清空或变形: %+v", stored.MJ)
	}
}

func TestNativeV9PromptAndPricing(t *testing.T) {
	for _, prompt := range []string{
		"a cat --v 9 --draft --hd", "a cat --v 9 --draft --thinking",
		"a cat --v 9 --draft=0", "a cat --v 9 --draft 1", "a cat --v 9 --thinking=false",
		"a cat --v 9 --q 1", "a cat --v 9 --quality 1", "a cat --v 9 --hd --ar 5:1",
		"a cat --v 9 --thinking --thinking 0", "a cat --v 9 --niji 8", "a cat --v 9 --hd --sd",
	} {
		if _, err := validateNativeMJPrompt(prompt); err == nil {
			t.Fatalf("invalid prompt accepted: %s", prompt)
		}
	}
	body, prompt, err := normalizeNativeMidjourneyImagineBody([]byte(`{"prompt":"a cat --v 9 --hd --thinking"}`), "fast")
	if err != nil {
		t.Fatal(err)
	}
	var actual map[string]any
	if err := json.Unmarshal(body, &actual); err != nil {
		t.Fatal(err)
	}
	if actual["fullActions"] != true || actual["mode"] != "fast" || actual["prompt"] != prompt {
		t.Fatalf("actual = %v", actual)
	}
	item := model.UserModel{CreditCost: 100, PriceTiers: map[string]int64{"mj:imagine": 100}}
	for key, expected := range map[string]int64{"mj:imagine_hd": 200, "mj:imagine_thinking": 250, "mj:imagine_hd_thinking": 350, "mj:imagine_draft": 50, "mj:upscale_4k": 250, "mj:v9_edit": 110} {
		cost, _ := UserModelUnitPrice(item, []string{key}, true)
		if cost != expected {
			t.Fatalf("tier %s: %d != %d", key, cost, expected)
		}
	}
	item.PriceTiers["mj:upscale_4k"] = 399
	if cost, _ := UserModelUnitPrice(item, []string{"mj:upscale_4k"}, true); cost != 399 {
		t.Fatalf("explicit override %d", cost)
	}
	src := "a cat --v 9 --hd --thinking"
	for op, expected := range map[string]string{"reroll": "mj:imagine_hd_thinking", "variation": "mj:imagine_hd", "pan": "mj:v9_edit", "zoom": "mj:v9_edit", "upscale_4k": "mj:upscale_4k", "upsample": "mj:upsample"} {
		got := midjourneyNativeActionCandidatesForPrompt(op, src)
		if len(got) != 1 || got[0] != expected {
			t.Fatalf("%s: %v", op, got)
		}
	}
	child := midjourneyNativeV9ChildPrompt("variation", src)
	if got := MidjourneyNativeBillingCandidates(child); len(got) != 1 || got[0] != "mj:imagine_hd" {
		t.Fatalf("child reroll = %v", got)
	}
	if child := midjourneyNativeV9ChildPrompt("enhance", "a cat --v 9 --draft"); child != "a cat --v 9" {
		t.Fatalf("enhanced prompt: %s", child)
	}
}

func TestNativeV9ReferenceLimits(t *testing.T) {
	for _, body := range []string{
		`{"prompt":"a cat --v 9","base64Array":["a","b","c","d","e"]}`,
		`{"prompt":"a cat --v 9","base64Array":[123]}`,
	} {
		if _, _, err := normalizeNativeMidjourneyImagineBody([]byte(body), "relax"); err == nil {
			t.Fatalf("accepted invalid refs: %s", body)
		}
	}
}
