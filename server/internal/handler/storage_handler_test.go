package handler

import (
	"bytes"
	"errors"
	"io"
	"testing"

	"github.com/isologue/fcwx/server/internal/service"
)

// 16MB 视频曾经超过 Next rewrite 的 10MB 默认上限，且 Go 上传入口只读到 15MB 参考图上限：
// 前者让请求卡在「服务器处理中」，后者即使代理修好也会把视频静默截断。这里锁住 Go 侧读取上限。
func TestReadUploadContentAllowsCanvasVideoLargerThanReferenceImageLimit(t *testing.T) {
	size := 16*1024*1024 + 123
	payload := bytes.Repeat([]byte{0x5a}, size)
	content, tooLarge, err := readUploadContent(bytes.NewReader(payload), service.MaxUploadBytes)
	if err != nil {
		t.Fatalf("读取上传内容失败: %v", err)
	}
	if tooLarge {
		t.Fatal("16MB 视频不应超过通用上传上限")
	}
	if len(content) != size || content[0] != 0x5a || content[size-1] != 0x5a {
		t.Fatalf("读取后长度 = %d，期望 %d（视频内容不能被 15MB 参考图上限截断）", len(content), size)
	}
	if service.MaxUploadBytes <= service.MaxReferenceImageBytes {
		t.Fatalf("通用上传上限 %d 必须大于参考图上限 %d", service.MaxUploadBytes, service.MaxReferenceImageBytes)
	}
}

func TestReadUploadContentRejectsWhenLimitExceeded(t *testing.T) {
	content, tooLarge, err := readUploadContent(bytes.NewReader(make([]byte, 11)), 10)
	if err != nil || !tooLarge || content != nil {
		t.Fatalf("超过上限应返回 tooLarge 且不返回内容，实际 content=%d tooLarge=%v err=%v", len(content), tooLarge, err)
	}
	content, tooLarge, err = readUploadContent(bytes.NewReader(make([]byte, 10)), 10)
	if err != nil || tooLarge || len(content) != 10 {
		t.Fatalf("恰好等于上限应允许：len=%d tooLarge=%v err=%v", len(content), tooLarge, err)
	}
}

func TestReadUploadContentPropagatesReadError(t *testing.T) {
	_, _, err := readUploadContent(io.MultiReader(bytes.NewReader([]byte("abc")), errReader{}), 10)
	if !errors.Is(err, errTestRead) {
		t.Fatalf("读取错误应原样返回，实际 %v", err)
	}
}

var errTestRead = errors.New("test read error")

type errReader struct{}

func (errReader) Read([]byte) (int, error) { return 0, errTestRead }
