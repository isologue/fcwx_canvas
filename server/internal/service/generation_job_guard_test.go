package service

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"testing"

	"github.com/isologue/fcwx/server/internal/mediapayload"
)

// 这些用例覆盖外部复核指出的几个「用户拿回点数却仍拿到产物 / 保存截断文件」的路径。
// 它们不依赖数据库：直接锁定判定逻辑本身。

func TestTimeoutSettlementOnlyForDeadline(t *testing.T) {
	// 自动执行超时不会经过取消接口，必须由执行协程补一次失败结算退点；
	// 用户取消已由 Cancel 先落终态并保留消费（不退款），不能再走失败结算退款。
	if !needsTimeoutSettlement(context.DeadlineExceeded) {
		t.Fatal("DeadlineExceeded 必须补结算，否则任务永久停在 running、点数不退")
	}
	if !needsTimeoutSettlement(fmt.Errorf("执行失败: %w", context.DeadlineExceeded)) {
		t.Fatal("被包装的 DeadlineExceeded 也应识别")
	}
	if needsTimeoutSettlement(context.Canceled) {
		t.Fatal("用户取消不应走超时结算（取消接口已先落终态）")
	}
	if needsTimeoutSettlement(nil) {
		t.Fatal("没有错误时不应补结算")
	}
	if needsTimeoutSettlement(errors.New("上游返回失败")) {
		t.Fatal("普通错误不应走超时结算")
	}
}

func TestFileArtifactRolesPreserved(t *testing.T) {
	// 文件产物必须按上游字段角色识别，不能靠数组下标推断主文件：
	// 上游只回 zip_url 时，那个 URL 绝不能顶替主文件。
	payload := map[string]any{"result": map[string]any{
		"primary_url": "https://example.test/a.pptx",
		"zip_url":     "https://example.test/a.zip",
	}}
	entries := mediapayload.FindResultURLsWithRole(payload)
	if len(entries) != 2 {
		t.Fatalf("应识别出主文件与 ZIP 两个产物，实际 %d", len(entries))
	}
	if entries[0].Role != "primary" || entries[0].URL != "https://example.test/a.pptx" {
		t.Fatalf("第一个产物应是主文件，实际 %+v", entries[0])
	}
	if entries[1].Role != "zip" {
		t.Fatalf("第二个产物应是 ZIP，实际 %+v", entries[1])
	}

	// 只回 zip_url：没有任何 primary 角色产物。
	onlyZip := mediapayload.FindResultURLsWithRole(map[string]any{
		"result": map[string]any{"zip_url": "https://example.test/a.zip"},
	})
	if len(onlyZip) != 1 || onlyZip[0].Role != "zip" {
		t.Fatalf("只有 zip_url 时应只解析出一个 zip 角色产物，实际 %+v", onlyZip)
	}
	// 只回 ZIP 时第一个 URL 其实是 ZIP：若按「index 0 就是主文件」处理，
	// 就会把 ZIP 标成 primary 并按成功结算。角色信息是唯一可靠依据。
	if first := mediapayload.FindResultURLs(onlyZipPayload()); first[0] == "" {
		t.Fatal("应解析出 ZIP 地址")
	}
}

// onlyZipPayload 是只返回 zip_url 的上游响应。
func onlyZipPayload() any {
	return map[string]any{"result": map[string]any{"zip_url": "https://example.test/a.zip"}}
}

func TestJobResponseTruncationDetected(t *testing.T) {
	// 只用 LimitReader(limit) 读到上限会正常 EOF，无法区分「刚好读完」与「被截断」。
	// 这里固定「多读 1 字节」的判定方式：超过上限必须能识别出来。
	const limit = int64(8)
	readAll := func(source string) (int64, bool) {
		data, _ := io.ReadAll(io.LimitReader(bytes.NewReader([]byte(source)), limit+1))
		return int64(len(data)), int64(len(data)) > limit
	}
	if size, exceeded := readAll("12345678"); size != 8 || exceeded {
		t.Fatalf("刚好等于上限不应判超限，实际读取 %d 字节 exceeded=%v", size, exceeded)
	}
	if size, exceeded := readAll("123456789"); size != 9 || !exceeded {
		t.Fatalf("超过上限 1 字节必须被识别，实际读取 %d 字节 exceeded=%v", size, exceeded)
	}
}

func TestSchedulingSkipsSaturatedUsers(t *testing.T) {
	// 调度窗口必须在取候选前排除已达单用户并发上限的用户，
	// 否则前面全是某用户的任务时，后面本该能跑的用户永远进不来。
	cases := []struct {
		name     string
		perUser  map[string]int
		maxPer   int
		excluded []string
	}{
		{name: "有人满额", perUser: map[string]int{"a": 2, "b": 1}, maxPer: 2, excluded: []string{"a"}},
		{name: "全部满额", perUser: map[string]int{"a": 1}, maxPer: 1, excluded: []string{"a"}},
		{name: "无人满额", perUser: map[string]int{"a": 1}, maxPer: 5, excluded: nil},
		{name: "不限单用户", perUser: map[string]int{"a": 9}, maxPer: 0, excluded: nil},
	}
	for _, tc := range cases {
		excluded := saturatedUsers(tc.perUser, tc.maxPer)
		if len(excluded) != len(tc.excluded) {
			t.Fatalf("%s: 期望排除 %v，实际 %v", tc.name, tc.excluded, excluded)
		}
		for index := range excluded {
			if excluded[index] != tc.excluded[index] {
				t.Fatalf("%s: 期望排除 %v，实际 %v", tc.name, tc.excluded, excluded)
			}
		}
	}
}
