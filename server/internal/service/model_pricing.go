package service

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/isologue/fcwx/server/internal/model"
)

var priceQualityOrder = []string{"480p", "720p", "768p", "1080p", "2K", "4K"}
var imagePriceResolutions = []string{"1K", "2K", "4K"}
var imagePriceQualities = []string{"low", "medium", "high", "xhigh", "max"}

// 必须与前端 web/src/lib/media-size.ts 的 imageSizePresets 保持一致。
// 图片预设尺寸区间是交叉的，只按最长边判断会把 1K 2:3 和 4K 1:1 判错。
var imagePresetScales = map[string]string{
	"1024x1024": "1K", "1024x1536": "1K", "1536x1024": "1K",
	"1024x768": "1K", "768x1024": "1K", "1536x864": "1K",
	"864x1536": "1K", "2016x864": "1K", "864x2016": "1K",
	"2048x2048": "2K", "1360x2048": "2K", "2048x1360": "2K",
	"2048x1536": "2K", "1536x2048": "2K", "2048x1152": "2K",
	"1152x2048": "2K", "2688x1152": "2K", "1152x2688": "2K",
	"2880x2880": "4K", "2336x3520": "4K", "3520x2336": "4K",
	"3312x2480": "4K", "2480x3312": "4K", "3840x2160": "4K",
	"2160x3840": "4K", "3840x1648": "4K", "1648x3840": "4K",
}

// NormalizeImageResolution 把图片清晰度统一成 1K/2K/4K；识别不了返回空。
func NormalizeImageResolution(value string) string {
	text := strings.ToUpper(strings.TrimSpace(value))
	if text == "1K" || text == "2K" || text == "4K" {
		return text
	}
	if widthText, heightText, ok := strings.Cut(strings.ToLower(text), "x"); ok {
		width, widthErr := strconv.Atoi(strings.TrimSpace(widthText))
		height, heightErr := strconv.Atoi(strings.TrimSpace(heightText))
		if widthErr == nil && heightErr == nil && width > 0 && height > 0 {
			if scale, exists := imagePresetScales[fmt.Sprintf("%dx%d", width, height)]; exists {
				return scale
			}
			return imageResolutionFromPixels(max(width, height))
		}
	}
	number, err := strconv.Atoi(text)
	if err != nil {
		return ""
	}
	return imageResolutionFromPixels(number)
}

func imageResolutionFromPixels(value int) string {
	switch {
	case value >= 3072:
		return "4K"
	case value >= 1536:
		return "2K"
	case value >= 768:
		return "1K"
	default:
		return ""
	}
}

// NormalizeImageQuality 把图片质量统一成 low/medium/high/xhigh/max；识别不了返回空。
func NormalizeImageQuality(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "low", "medium", "high", "xhigh":
		return strings.ToLower(strings.TrimSpace(value))
	case "veryhigh", "very_high", "highest":
		if strings.EqualFold(strings.TrimSpace(value), "highest") {
			return "max"
		}
		return "xhigh"
	case "max":
		return "max"
	default:
		return ""
	}
}

// NormalizePriceTierKey 接受视频清晰度（720p）或图片组合（2K|high）。
func NormalizePriceTierKey(value string) string {
	raw := strings.TrimSpace(value)
	if before, after, ok := strings.Cut(raw, "|"); ok {
		resolution := NormalizeImageResolution(before)
		quality := NormalizeImageQuality(after)
		if resolution == "" || quality == "" {
			return ""
		}
		return resolution + "|" + quality
	}
	quality := NormalizePriceQuality(raw)
	if !validPriceQuality(quality) {
		return ""
	}
	return quality
}

// ImageQualityKeys 返回图片价格档位的质量 key，供计费候选补齐无质量字段的协议。
func ImageQualityKeys() []string {
	return append([]string(nil), imagePriceQualities...)
}

func validImagePriceKey(value string) bool {
	resolution, quality, ok := strings.Cut(value, "|")
	if !ok {
		return false
	}
	resolutionOK := false
	for _, item := range imagePriceResolutions {
		if item == resolution {
			resolutionOK = true
		}
	}
	qualityOK := false
	for _, item := range imagePriceQualities {
		if item == quality {
			qualityOK = true
		}
	}
	return resolutionOK && qualityOK
}

// NormalizePriceQuality 把请求里的清晰度/尺寸统一成价格档位 key。
// 支持 720、720P、720p、1280x720、2K、4K 等写法；识别不了返回空。
func NormalizePriceQuality(value string) string {
	text := strings.ToUpper(strings.TrimSpace(value))
	if text == "" {
		return ""
	}
	if text == "2K" || text == "4K" {
		return text
	}
	if widthText, heightText, ok := strings.Cut(strings.ToLower(text), "x"); ok {
		width, widthErr := strconv.Atoi(strings.TrimSpace(widthText))
		height, heightErr := strconv.Atoi(strings.TrimSpace(heightText))
		if widthErr == nil && heightErr == nil && width > 0 && height > 0 {
			return qualityFromPixels(min(width, height))
		}
	}
	number, err := strconv.Atoi(strings.TrimSuffix(text, "P"))
	if err != nil {
		return ""
	}
	return qualityFromPixels(number)
}

func qualityFromPixels(value int) string {
	switch value {
	case 480:
		return "480p"
	case 720:
		return "720p"
	case 768:
		return "768p"
	case 1080:
		return "1080p"
	case 1440:
		return "2K"
	case 2160:
		return "4K"
	default:
		return ""
	}
}

func validPriceQuality(value string) bool {
	for _, quality := range priceQualityOrder {
		if quality == value {
			return true
		}
	}
	return false
}

// PriceTiersToCents 把接口传入的点数档位转成内部整数单位，并统一 key。
func PriceTiersToCents(input map[string]float64) (map[string]int64, error) {
	result := make(map[string]int64, len(input))
	for rawKey, value := range input {
		key := NormalizePriceTierKey(rawKey)
		if key == "" || (!validPriceQuality(key) && !validImagePriceKey(key)) {
			return nil, fmt.Errorf("不支持的清晰度档位：%s", rawKey)
		}
		if _, exists := result[key]; exists {
			return nil, fmt.Errorf("清晰度档位重复：%s", key)
		}
		cents, err := CreditsToCents(value)
		if err != nil {
			return nil, err
		}
		result[key] = cents
	}
	return result, nil
}

// PriceTiersToCredits 把内部整数单位转回点数，供接口下发前端。
func PriceTiersToCredits(input map[string]int64) map[string]float64 {
	result := make(map[string]float64, len(input))
	for key, value := range input {
		result[key] = CentsToCredits(value)
	}
	return result
}

// UserModelUnitPrice 按请求里识别出的清晰度选单价；多个候选时取最贵的，避免混用参数少扣费。
// 未配置的候选档位继承 credit_cost 基础价；图片与视频候选池按 imageContext 隔离，避免跨能力命中。
func UserModelUnitPrice(item model.UserModel, qualities []string, imageContext bool) (int64, string) {
	best := int64(-1)
	bestQuality := ""
	for _, raw := range qualities {
		key := NormalizePriceTierKey(raw)
		if key == "" {
			continue
		}
		// 图片价格键一定是「清晰度|质量」；视频价格键是独立清晰度。
		isImageKey := strings.Contains(key, "|")
		if isImageKey != imageContext {
			continue
		}
		value, ok := item.PriceTiers[key]
		if !ok {
			value = item.CreditCost
		}
		if value > best {
			best = value
			bestQuality = key
		}
	}
	if best >= 0 {
		return best, bestQuality
	}
	if key := NormalizePriceTierKey(item.DefaultQuality); key != "" {
		if (strings.Contains(key, "|")) == imageContext {
			if value, ok := item.PriceTiers[key]; ok {
				return value, key
			}
		}
	}
	return item.CreditCost, ""
}

// NormalizeDefaultQuality 校验默认清晰度必须是有效档位。
func NormalizeDefaultQuality(value string) (string, error) {
	key := NormalizePriceTierKey(value)
	if key == "" {
		if strings.TrimSpace(value) == "" {
			return "", nil
		}
		return "", errors.New("默认清晰度不合法")
	}
	return key, nil
}
