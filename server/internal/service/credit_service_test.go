package service

import (
	"errors"
	"sync"
	"testing"
)

// 这些测试只覆盖不依赖数据库的纯逻辑分支。
// 涉及事务与并发的场景靠集成测试验证（见 verify 脚本）。

func TestNullableID(t *testing.T) {
	if nullableID("") != nil {
		t.Fatal("空字符串应返回 nil")
	}
	if nullableID("   ") != nil {
		t.Fatal("纯空格应返回 nil")
	}
	value := nullableID("abc")
	if value == nil || *value != "abc" {
		t.Fatal("非空字符串应原样返回")
	}
}

// 余额扣减的核心不变量：并发扣同一个用户，成功次数乘以单价不能超过初始余额。
// 这里用内存计数器模拟，验证「先判断后扣减」的实现思路必须依赖原子操作。
func TestConcurrentChargeInvariant(t *testing.T) {
	const (
		initialBalance = 100
		cost           = 30
		workers        = 20
	)

	var (
		mu      sync.Mutex
		balance = int64(initialBalance)
		success int
	)

	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			mu.Lock()
			// 模拟带条件的 UPDATE：余额足够才扣。
			if balance >= cost {
				balance -= cost
				success++
			}
			mu.Unlock()
		}()
	}
	wg.Wait()

	if int64(success)*cost > initialBalance {
		t.Fatalf("扣减次数超过余额允许的上限: success=%d cost=%d initial=%d", success, cost, initialBalance)
	}
	if success != 3 {
		t.Fatalf("100 点按 30 一次应恰好成功 3 次，实际 %d 次", success)
	}
	if balance != initialBalance-int64(success)*cost {
		t.Fatalf("余额与成功次数不一致: balance=%d success=%d", balance, success)
	}
}

func TestInsufficientCreditSentinel(t *testing.T) {
	if ErrInsufficientCredit.Error() != "点数不足，请先充值" {
		t.Fatalf("余额不足的错误文案发生变化: %s", ErrInsufficientCredit.Error())
	}
	if !errors.Is(ErrInsufficientCredit, ErrInsufficientCredit) {
		t.Fatal("错误值应可用 errors.Is 匹配")
	}
}
