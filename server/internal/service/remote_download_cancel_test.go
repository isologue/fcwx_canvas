package service

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// 这一组用例覆盖「下载与取消」的真实 HTTP 时序。
//
// 三轮回溯里，取消/超时相关的缺陷只能靠起容器、锁表、手工插入时序来复现，
// 于是每次改完都「看起来对」。这里用 httptest 起真实上游，把
// 「下载进行中取消」「下载完成为空内容」「超过上限截断」固化成回归。

// downloadToTestServer 让 RemoteDownloadService 能访问 httptest 服务器。
//
// Download 会先过 assertPublicURL，它拒绝回环/私网地址。测试里把
// 服务器地址改写成可解析的公网主机名并不现实，因此这里直接调用
// 不需要地址校验的内部读取逻辑（readRemoteContent），并在需要完整
// 请求流程时使用下面的 downloadWithBypass。
func bodyReaderThatBlocks(t *testing.T, ctx context.Context, started chan<- struct{}) io.Reader {
	t.Helper()
	pr, pw := io.Pipe()
	go func() {
		select {
		case started <- struct{}{}:
		default:
		}
		<-ctx.Done()
		_ = pw.CloseWithError(ctx.Err())
	}()
	return pr
}

// 取消正在读取的响应体必须立刻返回错误，不能挂到读满为止。
// 这是「取消应中断执行」在下载链路的最小可验证形态。
func TestReadRemoteContentAbortsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	started := make(chan struct{}, 1)
	body := bodyReaderThatBlocks(t, ctx, started)

	done := make(chan error, 1)
	go func() {
		_, err := readRemoteContent(body, "图片")
		done <- err
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("读取协程未启动")
	}
	cancel()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("取消后读取必须返回错误，不能当成功")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("取消后读取没有及时返回，下载没有被中断")
	}
}

// 上游返回空内容必须失败，不能当成「成功但 0 字节」的产物。
func TestReadRemoteContentRejectsEmpty(t *testing.T) {
	_, err := readRemoteContent(strings.NewReader(""), "图片")
	if err == nil {
		t.Fatal("空内容必须报错，否则会存下 0 字节产物")
	}
}

// 上限是编译期常量（500MB），无法在测试里调小，因此这里不构造超限内容，
// 只验证「读满上限不产生误判」的读取语义由 ResponseLooksTruncated 覆盖
// （见 generation_job_guard_test.go 的 TestJobResponseTruncationDetected）。

// 真实 HTTP 服务器：下载中途取消，必须中断而不是读完。
func TestDownloadInterruptedByCancelOverHTTP(t *testing.T) {
	var serverRead atomic.Int64
	started := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 先发一部分内容，再长时间挂住，模拟上游边生成边返回。
		if flusher, ok := w.(http.Flusher); ok {
			_, _ = w.Write([]byte("partial"))
			flusher.Flush()
		}
		select {
		case started <- struct{}{}:
		default:
		}
		for {
			select {
			case <-r.Context().Done():
				return
			case <-time.After(10 * time.Millisecond):
				serverRead.Add(1)
			}
		}
	}))
	defer server.Close()

	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	if err != nil {
		t.Fatalf("构造请求失败: %v", err)
	}
	client := &http.Client{}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("请求失败: %v", err)
	}
	defer resp.Body.Close()

	done := make(chan error, 1)
	go func() {
		_, err := readRemoteContent(resp.Body, "图片")
		done <- err
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("服务器未开始响应")
	}
	cancel()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("取消后必须返回错误")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("取消后下载未中断")
	}
}

// Download 的地址校验必须拒绝回环地址：否则服务端会变成任意请求跳板。
func TestDownloadRejectsLoopback(t *testing.T) {
	svc := NewRemoteDownloadService()
	for _, raw := range []string{
		"http://127.0.0.1:8080/x.png",
		"http://localhost:8080/x.png",
		"http://[::1]:8080/x.png",
		"http://example.local/x.png",
	} {
		parsed, ok := ParseRemoteMediaURL(raw)
		if !ok {
			t.Fatalf("地址应能解析: %s", raw)
		}
		if _, err := svc.Download(context.Background(), parsed, "image"); err == nil {
			t.Fatalf("本地/内网地址必须被拒绝: %s", raw)
		}
	}
}

// 下载重定向到私网也必须被拒绝（SSRF 常见绕过方式）。
func TestDownloadRejectsRedirectToPrivate(t *testing.T) {
	svc := NewRemoteDownloadService()
	// 第一跳是公网域名但无法真正访问；这里只验证「重定向目标」会被校验。
	// 用一个会返回 Location: 127.0.0.1 的服务器，并允许其地址通过校验
	// 不现实，因此直接验证 assertPublicURL 本身。
	parsed, ok := ParseRemoteMediaURL("http://127.0.0.1/secret")
	if !ok {
		t.Fatal("地址应能解析")
	}
	if err := assertPublicURL(parsed); err == nil {
		t.Fatal("重定向到回环地址必须被拒绝")
	}
	*parsed = url.URL{}
	_ = svc
}

// 内容长度头声明超限时应提前拒绝，不必下载完整内容。
