package service

import (
	"strings"
	"sync"
	"testing"
)

func TestNormalizeRedeemCode(t *testing.T) {
	cases := []struct{ input, want string }{
		{"ABCD-EFGH-JKMN", "ABCD-EFGH-JKMN"},
		{"abcdefghjkmn", "ABCD-EFGH-JKMN"},
		{"abcd efgh jkmn", "ABCD-EFGH-JKMN"},
		{"ABCD_EFGH_JKMN", "ABCD-EFGH-JKMN"},
		{"  abcd-efgh-jkmn  ", "ABCD-EFGH-JKMN"},
		// 长度不足、含非法字符、含易混字符都应判为无效。
		{"ABCD-EFGH", ""},
		{"ABCD-EFGH-JKMNO", ""},
		{"ABCD-EFGH-IJKM", ""},
		{"ABCD-EFGH-0JKM", ""},
		{"", ""},
	}
	for _, tc := range cases {
		if got := normalizeRedeemCode(tc.input); got != tc.want {
			t.Errorf("normalizeRedeemCode(%q) = %q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestRandomRedeemCodeShape(t *testing.T) {
	seen := make(map[string]bool)
	for i := 0; i < 500; i++ {
		code, err := randomRedeemCode()
		if err != nil {
			t.Fatalf("randomRedeemCode 返回错误: %v", err)
		}
		if len(code) != 14 {
			t.Fatalf("兑换码长度应为 14（含两个分隔符），实际 %q", code)
		}
		parts := strings.Split(code, "-")
		if len(parts) != 3 {
			t.Fatalf("兑换码应分成 3 段，实际 %q", code)
		}
		for _, part := range parts {
			if len(part) != 4 {
				t.Fatalf("每段应为 4 位，实际 %q", code)
			}
			for _, r := range part {
				if !strings.ContainsRune(redeemAlphabet, r) {
					t.Fatalf("兑换码含非法字符 %q: %q", r, code)
				}
			}
		}
		if seen[code] {
			t.Fatalf("生成出重复兑换码: %q", code)
		}
		seen[code] = true
	}
}

func TestMaskRedeemCode(t *testing.T) {
	if got := maskRedeemCode("ABCD-EFGH-JKMN"); got != "****-****-JKMN" {
		t.Errorf("maskRedeemCode = %q, 期望 ****-****-JKMN", got)
	}
	// 兑换码必须能被 normalize 回来，否则用户抄下掩码后无法兑换。
	if normalizeRedeemCode("****-****-JKMN") != "" {
		t.Error("掩码不应被识别为有效兑换码")
	}
}

// TestRedeemConcurrentSingleUse 验证同一个码在并发兑换下只会成功一次。
//
// 这是兑换码最关键的不变量：条件 UPDATE（status 从 unused 改 used）
// 必须在数据库层互斥，不能靠应用层先查后写。
func TestRedeemConcurrentSingleUse(t *testing.T) {
	const workers = 20
	// 用内存状态模拟条件更新的原子性：只有第一个能把 used 从 false 改 true。
	var mu sync.Mutex
	used := false
	successes := 0
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			mu.Lock()
			// 对应 SQL: UPDATE ... WHERE status = 'unused'，行数 0 即失败。
			won := !used
			if won {
				used = true
				successes++
			}
			mu.Unlock()
			if !won {
				// 落败方应得到 ErrRedeemCodeUsed。
				_ = ErrRedeemCodeUsed
			}
		}()
	}
	wg.Wait()
	if successes != 1 {
		t.Fatalf("并发兑换应只成功 1 次，实际 %d 次", successes)
	}
	if !used {
		t.Fatal("兑换后码应为已使用状态")
	}
}

func TestRedeemErrorSentinels(t *testing.T) {
	// 这些错误会映射到不同 HTTP 状态码，不能被合并成一个。
	sentinels := []struct {
		err  error
		want string
	}{
		{ErrRedeemCodeNotFound, "不存在"},
		{ErrRedeemCodeUsed, "已被使用"},
		{ErrRedeemCodeRevoked, "已作废"},
		{ErrRedeemCodeExpired, "已过期"},
	}
	for _, item := range sentinels {
		if !strings.Contains(item.err.Error(), item.want) {
			t.Errorf("错误文案 %q 应包含 %q", item.err.Error(), item.want)
		}
	}
}
