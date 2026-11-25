package service

import (
	"fmt"
	"net/url"
	"strings"

	"github.com/infinite-canvas/server/internal/model"
)

// RawPrompt 是一条解析后的提示词。可选字段用指针，
// 以便在序列化时区分「没有这个字段」和「字段为空字符串」。
type RawPrompt struct {
	ID                 string   `json:"id"`
	StableID           *string  `json:"stableId,omitempty"`
	Title              string   `json:"title"`
	Prompt             string   `json:"prompt"`
	Description        string   `json:"description"`
	CoverURL           string   `json:"coverUrl"`
	ReferenceImageURLs []string `json:"referenceImageUrls"`
	Tags               []string `json:"tags"`
	Preview            string   `json:"preview"`
	CreatedAt          string   `json:"createdAt"`
	UpdatedAt          string   `json:"updatedAt"`
	Author             *string  `json:"author,omitempty"`
	SourceURL          *string  `json:"sourceUrl,omitempty"`
	ImageMode          *string  `json:"imageMode,omitempty"`
	ImageModel         *string  `json:"imageModel,omitempty"`
	ImageSize          *string  `json:"imageSize,omitempty"`
	ImageCount         *float64 `json:"imageCount,omitempty"`
}

// ParsePromptSourceData 解析来源 JSON。
//
// 各家来源的字段并不统一，这里只强制要求 title 与 prompt；
// 其余字段按类型尽力取值，取不到的按空处理，避免个别条目把整次同步打断。
func ParsePromptSourceData(data any, source model.PromptSource) ([]RawPrompt, error) {
	rows, ok := data.([]any)
	if !ok {
		return nil, fmt.Errorf("提示词来源 %s 的 JSON 根节点必须是数组", source.Name)
	}
	seen := make(map[string]bool, len(rows))
	items := make([]RawPrompt, 0, len(rows))

	for index, raw := range rows {
		record, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		title := strings.TrimSpace(stringValue(record["title"]))
		prompt := strings.TrimSpace(stringValue(record["prompt"]))
		if title == "" || prompt == "" {
			continue
		}
		stableID := strings.TrimSpace(stringValue(record["id"]))
		id := stableID
		if id == "" {
			id = fmt.Sprintf("%s-%04d", source.ID, index+1)
		}
		if seen[id] {
			continue
		}
		seen[id] = true

		referenceURLs := make([]string, 0, 2)
		for _, item := range stringArray(record["referenceImageUrls"]) {
			referenceURLs = append(referenceURLs, absoluteURL(source.URL, item))
		}
		coverURL := absoluteURL(source.URL, stringValue(record["coverUrl"]))
		if coverURL == "" && len(referenceURLs) > 0 {
			coverURL = referenceURLs[0]
		}

		item := RawPrompt{
			ID:                 id,
			Title:              title,
			Prompt:             prompt,
			Description:        stringValue(record["description"]),
			CoverURL:           coverURL,
			ReferenceImageURLs: referenceURLs,
			Tags:               stringArray(record["tags"]),
			Preview:            stringValue(record["preview"]),
			CreatedAt:          stringValue(record["createdAt"]),
			UpdatedAt:          stringValue(record["updatedAt"]),
		}
		if stableID != "" {
			value := stableID
			item.StableID = &value
		}
		item.Author = optionalString(record["author"])
		item.SourceURL = optionalString(absoluteURL(source.URL, stringValue(record["sourceUrl"])))
		item.ImageMode = optionalString(record["imageMode"])
		item.ImageModel = optionalString(record["imageModel"])
		item.ImageSize = optionalString(record["imageSize"])
		if count := optionalNumber(record["imageCount"]); count != nil {
			item.ImageCount = count
		}
		items = append(items, item)
	}
	return items, nil
}

func stringValue(value any) string {
	switch node := value.(type) {
	case string:
		return node
	case float64:
		// JSON 数字统一按浮点解析，整数值去掉多余的 .0，避免出现 "123.0"。
		if node == float64(int64(node)) {
			return fmt.Sprintf("%d", int64(node))
		}
		return fmt.Sprintf("%v", node)
	case bool:
		if node {
			return "true"
		}
		return "false"
	}
	return ""
}

func stringArray(value any) []string {
	items, ok := value.([]any)
	if !ok {
		return []string{}
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		text := strings.TrimSpace(stringValue(item))
		if text != "" {
			out = append(out, text)
		}
	}
	return out
}

func optionalString(value any) *string {
	text := strings.TrimSpace(stringValue(value))
	if text == "" {
		return nil
	}
	return &text
}

func optionalNumber(value any) *float64 {
	number, ok := value.(float64)
	if !ok || number <= 0 {
		return nil
	}
	return &number
}

// absoluteURL 把相对路径按来源地址补全；失败时原样返回。
func absoluteURL(baseURL, path string) string {
	if path == "" {
		return ""
	}
	base, err := url.Parse(baseURL)
	if err != nil {
		return path
	}
	ref, err := url.Parse(path)
	if err != nil {
		return path
	}
	return base.ResolveReference(ref).String()
}
