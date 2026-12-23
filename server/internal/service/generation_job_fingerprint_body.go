package service

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"strings"
)

// generationMultipartFingerprintPart 是 multipart 提交的稳定指纹单元。
// boundary 每次序列化都会变化，因此不能把原始 multipart 字节或 Content-Type 里的 boundary 放进请求指纹。
type generationMultipartFingerprintPart struct {
	Name        string `json:"name"`
	FileName    string `json:"fileName,omitempty"`
	ContentType string `json:"contentType,omitempty"`
	Size        int    `json:"size"`
	SHA256      string `json:"sha256"`
}

// generationBodyFingerprint 对请求体做稳定指纹：
// - multipart/form-data：解析 part，按字段名/文件名/part Content-Type/内容 SHA-256 规范化排序；
// - 其它类型：直接对原始字节做 SHA-256。
// 第二个返回值是用于指纹的 Content-Type（multipart 去掉 boundary 参数）。
func generationBodyFingerprint(body []byte, contentType string) (digest string, normalizedContentType string) {
	normalizedContentType = strings.TrimSpace(contentType)
	mediaType, params, err := mime.ParseMediaType(normalizedContentType)
	if err != nil || !strings.EqualFold(mediaType, "multipart/form-data") {
		return sha256Hex(body), normalizedContentType
	}
	boundary := params["boundary"]
	if boundary == "" {
		return sha256Hex(body), mediaType
	}
	reader := multipart.NewReader(bytes.NewReader(body), boundary)
	parts := make([]generationMultipartFingerprintPart, 0, 8)
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			// 畸形 multipart 不能进行稳定解析；退回原始字节，至少不把不同畸形请求误判为同一请求。
			return sha256Hex(body), mediaType
		}
		data, readErr := io.ReadAll(part)
		_ = part.Close()
		if readErr != nil {
			return sha256Hex(body), mediaType
		}
		parts = append(parts, generationMultipartFingerprintPart{
			Name:        part.FormName(),
			FileName:    part.FileName(),
			ContentType: part.Header.Get("Content-Type"),
			Size:        len(data),
			SHA256:      sha256Hex(data),
		})
	}
	// 保留 multipart part 的原始顺序（同名字段/多张参考图顺序可能影响上游执行），只忽略 boundary；
	// 不同 boundary、相同 part 顺序与内容仍得到同一个指纹。
	canonical, _ := json.Marshal(parts)
	return sha256Hex(canonical), strings.ToLower(mediaType)
}
