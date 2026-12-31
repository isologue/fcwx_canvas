package service

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/isologue/fcwx/server/internal/mediapayload"
)

// normalizeRequestedMidjourneyMode 校验用户/接口传入的 MJ 速度；空串按 Relax。
// 速度由请求显式选择，不再读取渠道密钥配置；非法值必须拒绝，不能静默降级。
func normalizeRequestedMidjourneyMode(value string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "", "relax":
		return "relax", nil
	case "fast":
		return "fast", nil
	}
	return "", fmt.Errorf("%w: MJ 速度只支持 relax 或 fast", ErrJobInvalid)
}

// 提示词里手写的速度参数不能绕过按钮/计费选择；服务端统一剥离，只按显式 speed 写入 mode。
var nativeMidjourneySpeedFlagPattern = regexp.MustCompile(`(?i)(^|\s)--(?:fast|relax|turbo)(\s+|$)`)

func stripNativeMidjourneySpeedFlags(prompt string) string {
	cleaned := nativeMidjourneySpeedFlagPattern.ReplaceAllString(prompt, "$1")
	return strings.TrimSpace(cleaned)
}

// normalizeNativeMidjourneyImagineBody 规范化原生异步协议的文生图/垫图请求体：
// 上游使用 {model:"midjourney", prompt, mode, base64Array?, fullActions?}；V9 自动请求完整动作，速度由服务端按 speed 写入，
// 模型固定为 midjourney（渠道模型名只用于本系统候选校验与计价，不发给上游）。
// 返回规范化后的请求体与原始提示词（供调用日志/动作源任务记录）。
func normalizeNativeMidjourneyImagineBody(body []byte, mode string) ([]byte, string, error) {
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, "", fmt.Errorf("%w: 请求体格式错误", ErrJobInvalid)
	}
	prompt, _ := payload["prompt"].(string)
	prompt = stripNativeMidjourneySpeedFlags(prompt)
	prompt, promptErr := validateNativeMJPrompt(prompt)
	if promptErr != nil {
		return nil, "", promptErr
	}
	if strings.TrimSpace(prompt) == "" {
		return nil, "", fmt.Errorf("%w: 缺少提示词", ErrJobInvalid)
	}
	if rawModel, ok := payload["model"]; ok {
		if text := strings.TrimSpace(fmt.Sprint(rawModel)); text != "" && !strings.EqualFold(text, "midjourney") {
			return nil, "", fmt.Errorf("%w: Midjourney 原生协议只支持 model=midjourney", ErrJobInvalid)
		}
	}
	normalized := map[string]any{
		"model":  "midjourney",
		"prompt": prompt,
		"mode":   normalizeMidjourneyMode(mode),
	}
	if nativeMJFlags(prompt).version == "9" {
		// No extra operation is submitted here. The upstream returns available buttons.
		normalized["fullActions"] = true
	}
	if refs, ok := payload["base64Array"]; ok {
		list, ok := refs.([]any)
		if !ok || len(list) > 4 {
			return nil, "", fmt.Errorf("%w: Midjourney 最多支持 4 张参考图", ErrJobInvalid)
		}
		total := 0
		for _, ref := range list {
			value, ok := ref.(string)
			if !ok || strings.TrimSpace(value) == "" {
				return nil, "", fmt.Errorf("%w: Midjourney 参考图格式错误", ErrJobInvalid)
			}
			total += len(value)
		}
		if total > 8*1024*1024 {
			return nil, "", fmt.Errorf("%w: Midjourney 参考图编码总长超过 8 MiB", ErrJobInvalid)
		}
		if len(list) > 0 {
			normalized["base64Array"] = list
		}
	}
	raw, err := json.Marshal(normalized)
	if err != nil {
		return nil, "", fmt.Errorf("%w: 请求体格式错误", ErrJobInvalid)
	}
	return raw, prompt, nil
}

// withNativeMidjourneyLogParams 把实际发给上游的原生请求字段并入调用日志参数，
// 让 ai_call_logs.request_params 能还原真实的 model/mode/prompt（或 action），
// 与 generation_jobs.body_bytes、midjourney_mode 对齐；base64Array 不写入日志。
func withNativeMidjourneyLogParams(paramsRaw, body []byte, mode string) []byte {
	params := map[string]any{}
	if len(paramsRaw) > 0 {
		_ = json.Unmarshal(paramsRaw, &params)
	}
	var actual map[string]any
	if len(body) > 0 {
		_ = json.Unmarshal(body, &actual)
	}
	for key, value := range actual {
		if key == "base64Array" {
			continue
		}
		params[key] = value
	}
	if mode != "" {
		params["mode"] = mode
	}
	raw, err := json.Marshal(params)
	if err != nil {
		return paramsRaw
	}
	return raw
}

// parseNativeMidjourneyActionBody 解析原生动作请求：需要父任务号（用于回源校验）与动作 ID。
// 前端可能传 {taskId, action} 或 {taskId, customId}；上游最终只收 {model:"midjourney", action}。
func parseNativeMidjourneyActionBody(body []byte) (taskID, actionID string, err error) {
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", "", fmt.Errorf("%w: 动作请求格式错误", ErrJobInvalid)
	}
	taskID = strings.TrimSpace(mediapayload.StringValue(payload["taskId"]))
	if taskID == "" {
		taskID = strings.TrimSpace(mediapayload.StringValue(payload["task_id"]))
	}
	if taskID == "" {
		return "", "", fmt.Errorf("%w: 缺少 Midjourney 任务 ID", ErrJobInvalid)
	}
	actionID = strings.TrimSpace(mediapayload.StringValue(payload["action"]))
	if actionID == "" {
		actionID = strings.TrimSpace(mediapayload.StringValue(payload["customId"]))
	}
	if actionID == "" {
		actionID = strings.TrimSpace(mediapayload.StringValue(payload["custom_id"]))
	}
	if actionID == "" {
		return "", "", fmt.Errorf("%w: 缺少 Midjourney 动作 ID", ErrJobInvalid)
	}
	return taskID, actionID, nil
}

func nativeMidjourneyActionBody(actionID string) []byte {
	raw, _ := json.Marshal(map[string]any{"model": "midjourney", "action": actionID})
	return raw
}
