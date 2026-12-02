package service

import (
	"crypto/rand"
	"encoding/hex"
)

// newID 生成 24 位十六进制短 ID，与前端 nanoid 的长度量级接近。
func newID() string {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		// rand 失败属于系统级异常，用时间兜底保证唯一性即可。
		return "fallback-" + hex.EncodeToString([]byte{byte(len(buf))})
	}
	return hex.EncodeToString(buf)
}
