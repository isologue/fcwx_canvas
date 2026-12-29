package service

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
)

// GrokAPIFormat 是 Grok 图像协议（OpenAI Images 风格路径，按 xAI 文档使用 aspect_ratio / resolution / quality）。
const GrokAPIFormat = "grok"

func IsGrokFormat(apiFormat string) bool {
	return strings.EqualFold(strings.TrimSpace(apiFormat), GrokAPIFormat)
}

// xAI 图像接口支持的 aspect_ratio 枚举（含 auto）。
var grokAspectRatioValues = map[string]bool{
	"1:1": true, "3:4": true, "4:3": true, "9:16": true, "16:9": true,
	"2:3": true, "3:2": true, "9:19.5": true, "19.5:9": true, "9:20": true,
	"20:9": true, "1:2": true, "2:1": true, "21:9": true, "5:2": true,
	"auto": true,
}

func grokURLPath(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return strings.TrimRight(strings.ToLower(parsed.Path), "/")
}

func IsGrokImageGenerationURL(raw string) bool {
	return strings.HasSuffix(grokURLPath(raw), "/images/generations")
}

func IsGrokImageEditURL(raw string) bool {
	return strings.HasSuffix(grokURLPath(raw), "/images/edits")
}

func grokImageReferenceValid(value any) bool {
	item, ok := value.(map[string]any)
	if !ok {
		return false
	}
	for _, key := range []string{"url", "file_id"} {
		if text, ok := item[key].(string); ok && strings.TrimSpace(text) != "" {
			return true
		}
	}
	return false
}

// validateGrokImageBody 按 xAI 图像文档校验 Grok 请求：
// - 文生图 POST /v1/images/generations：model、prompt，可选 aspect_ratio/resolution/quality/response_format；
// - 图生图 POST /v1/images/edits：额外要求 image（单图）或 images（1~5 张多图引用）且互斥。
// 未指定 resolution/quality 时按文档默认（1k；生成 low、编辑 medium）参与计费；n 固定 1。
func validateGrokImageBody(raw []byte, targetURL string) error {
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("%w: Grok 协议请求体格式错误", ErrJobInvalid)
	}
	model, _ := payload["model"].(string)
	if strings.TrimSpace(model) == "" {
		return fmt.Errorf("%w: Grok 协议缺少模型信息", ErrJobInvalid)
	}
	prompt, _ := payload["prompt"].(string)
	if strings.TrimSpace(prompt) == "" {
		return fmt.Errorf("%w: Grok 协议缺少提示词", ErrJobInvalid)
	}
	if rawDeferred, ok := payload["deferred"]; ok && rawDeferred != nil {
		if deferred, ok := rawDeferred.(bool); !ok || deferred {
			return fmt.Errorf("%w: Grok 协议暂不支持 deferred 异步任务", ErrJobInvalid)
		}
	}
	if rawResolution, ok := payload["resolution"]; ok && rawResolution != nil {
		resolution, ok := rawResolution.(string)
		if !ok {
			return fmt.Errorf("%w: Grok 协议 resolution 仅支持 1k、2k", ErrJobInvalid)
		}
		switch strings.ToLower(strings.TrimSpace(resolution)) {
		case "1k", "2k":
		default:
			return fmt.Errorf("%w: Grok 协议 resolution 仅支持 1k、2k", ErrJobInvalid)
		}
	}
	if rawQuality, ok := payload["quality"]; ok && rawQuality != nil {
		quality, ok := rawQuality.(string)
		if !ok {
			return fmt.Errorf("%w: Grok 协议 quality 仅支持 low、medium、auto", ErrJobInvalid)
		}
		switch strings.ToLower(strings.TrimSpace(quality)) {
		case "low", "medium", "auto":
		default:
			return fmt.Errorf("%w: Grok 协议 quality 仅支持 low、medium、auto", ErrJobInvalid)
		}
	}
	if rawAspect, ok := payload["aspect_ratio"]; ok && rawAspect != nil {
		aspect, ok := rawAspect.(string)
		if !ok || !grokAspectRatioValues[strings.TrimSpace(aspect)] {
			return fmt.Errorf("%w: Grok 协议 aspect_ratio 不在上游支持列表", ErrJobInvalid)
		}
	}
	if rawFormat, ok := payload["response_format"]; ok && rawFormat != nil {
		format, ok := rawFormat.(string)
		if !ok || strings.TrimSpace(format) != "url" {
			return fmt.Errorf("%w: Grok 协议当前仅支持 response_format=url", ErrJobInvalid)
		}
	}
	if rawN, ok := payload["n"]; ok && rawN != nil {
		n, ok := rawN.(float64)
		if !ok || n != 1 {
			return fmt.Errorf("%w: Grok 协议当前一次仅支持 n=1", ErrJobInvalid)
		}
	}
	edit := IsGrokImageEditURL(targetURL)
	image, hasImage := payload["image"]
	images, hasImages := payload["images"]
	if hasImage && hasImages {
		return fmt.Errorf("%w: Grok 协议的 image 与 images 不能同时提供", ErrJobInvalid)
	}
	if edit {
		if !hasImage && !hasImages {
			return fmt.Errorf("%w: Grok 图生图缺少输入图片（image 或 images）", ErrJobInvalid)
		}
		if hasImage {
			if !grokImageReferenceValid(image) {
				return fmt.Errorf("%w: Grok 协议的 image 需要非空 url 或 file_id", ErrJobInvalid)
			}
		}
		if hasImages {
			list, ok := images.([]any)
			if !ok || len(list) < 1 || len(list) > 5 {
				return fmt.Errorf("%w: Grok 协议 images 需要 1~5 张输入图片", ErrJobInvalid)
			}
			for _, item := range list {
				if !grokImageReferenceValid(item) {
					return fmt.Errorf("%w: Grok 协议的每张输入图片都需要非空 url 或 file_id", ErrJobInvalid)
				}
			}
		}
	} else if hasImage || hasImages {
		return fmt.Errorf("%w: Grok 图生图请使用 /v1/images/edits 并传入 image/images", ErrJobInvalid)
	}
	return nil
}

// normalizeGrokBillingBody 把省略或 auto 的 resolution/quality 按文档默认值
// （1k；生成 low、编辑 medium）写进计费解析副本，保证上游实际档位与扣点档位一致；
// 原始请求体不做改写。
func normalizeGrokBillingBody(raw []byte, edit bool) []byte {
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return raw
	}
	changed := false
	if value, ok := payload["resolution"]; !ok || value == nil {
		payload["resolution"] = "1k"
		changed = true
	} else if text, ok := value.(string); ok && (strings.TrimSpace(text) == "" || strings.EqualFold(strings.TrimSpace(text), "auto")) {
		payload["resolution"] = "1k"
		changed = true
	}
	if value, ok := payload["quality"]; !ok || value == nil {
		if edit {
			payload["quality"] = "medium"
		} else {
			payload["quality"] = "low"
		}
		changed = true
	} else if text, ok := value.(string); ok && (strings.TrimSpace(text) == "" || strings.EqualFold(strings.TrimSpace(text), "auto")) {
		if edit {
			payload["quality"] = "medium"
		} else {
			payload["quality"] = "low"
		}
		changed = true
	}
	if !changed {
		return raw
	}
	normalized, err := json.Marshal(payload)
	if err != nil {
		return raw
	}
	return normalized
}
