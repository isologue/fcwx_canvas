package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/model"
)

// Midjourney 原生异步协议（AnyModelX）的端到端回归：
// 真实 runJob → execute（提交/轮询）→ 转存 → 结算 → result_json（taskId/operations），
// 以及动作任务（POST /tasks/{id}/actions）与 REQUIRES_REVIEW 的停止/退款行为。
//
// 上游用本地 httptest 模拟，图片地址写成公网字面量并通过自定义 DialContext 转回 fixture，
// 不访问任何真实上游、不消耗任何真实额度。

var nativePNG, _ = base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSk0AAAAASUVORK5CYII=")

type nativeMJFixture struct {
	server      *httptest.Server
	createCalls atomic.Int64
	pollCalls   atomic.Int64
	actionCalls atomic.Int64
	imgCalls    atomic.Int64
	lastAuth    atomic.Value
	lastCreate  atomic.Value
	lastAction  atomic.Value
}

func newNativeMJFixture(t *testing.T) *nativeMJFixture {
	t.Helper()
	f := &nativeMJFixture{}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		writeJSON := func(value any) {
			_ = json.NewEncoder(w).Encode(value)
		}
		if auth := r.Header.Get("Authorization"); auth != "" {
			f.lastAuth.Store(auth)
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/midjourney/tasks":
			f.createCalls.Add(1)
			body, _ := io.ReadAll(r.Body)
			f.lastCreate.Store(string(body))
			var payload map[string]any
			_ = json.Unmarshal(body, &payload)
			id := "task_img"
			if strings.Contains(strings.ToLower(stringValueForTest(payload["prompt"])), "review") {
				id = "task_review"
			}
			writeJSON(map[string]any{"id": id, "model": "midjourney", "status": "NOT_START", "data": []any{}, "actions": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/midjourney/tasks/task_img":
			f.pollCalls.Add(1)
			if r.URL.Query().Get("split") != "1" {
				http.Error(w, "missing split=1", http.StatusBadRequest)
				return
			}
			if f.pollCalls.Load() == 1 {
				writeJSON(map[string]any{"id": "task_img", "status": "IN_PROGRESS", "progress": "40%"})
				return
			}
			writeJSON(map[string]any{
				"id":     "task_img",
				"status": "SUCCESS",
				"data": []any{
					map[string]any{"url": "http://8.8.8.8/native-1.png"},
					map[string]any{"url": "http://8.8.8.8/native-2.png"},
					map[string]any{"url": "http://8.8.8.8/native-3.png"},
					map[string]any{"url": "http://8.8.8.8/native-4.png"},
				},
				"gridImageUrl": "http://8.8.8.8/native-grid.png",
				"actions": []any{
					map[string]any{"id": "MJ::JOB::upsample::1::a", "label": "U1", "operation": "upsample"},
					map[string]any{"id": "MJ::JOB::upscale_hd::1::a", "label": "Upscale (Creative)", "operation": "upscale_hd"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/midjourney/tasks/task_img/actions":
			f.actionCalls.Add(1)
			body, _ := io.ReadAll(r.Body)
			f.lastAction.Store(string(body))
			writeJSON(map[string]any{"id": "task_u1", "model": "midjourney", "status": "NOT_START", "data": []any{}, "actions": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/midjourney/tasks/task_u1":
			writeJSON(map[string]any{
				"id":     "task_u1",
				"status": "SUCCESS",
				"data":   []any{map[string]any{"url": "http://8.8.8.8/u1.png"}},
				"actions": []any{
					map[string]any{"id": "MJ::JOB::upscale_hd::1::b", "label": "Upscale (Creative)", "operation": "upscale_hd"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/midjourney/tasks/task_review":
			f.pollCalls.Add(1)
			writeJSON(map[string]any{"id": "task_review", "status": "REQUIRES_REVIEW", "progress": "100%"})
		case r.Method == http.MethodGet && (strings.HasPrefix(r.URL.Path, "/native-") || r.URL.Path == "/u1.png"):
			f.imgCalls.Add(1)
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(nativePNG)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(f.server.Close)
	return f
}

func stringValueForTest(value any) string {
	text, _ := value.(string)
	return text
}

func wireNativeExecution(t *testing.T, fixture *nativeMJFixture, prompt string) (*GenerationJobService, *model.GenerationJob, context.Context, context.CancelFunc) {
	t.Helper()
	db := newSettlementDB(t)
	migrateArtifactTables(t, db)
	adaptRawSQLForSQLite(t, db)
	if err := db.AutoMigrate(&model.Channel{}, &model.ChannelCredential{}); err != nil {
		t.Fatalf("建渠道表失败: %v", err)
	}
	svc, job := seedChargedJob(t, db, model.JobStatusRunning, false)

	cipher, err := crypto.NewCipher("test-secret-for-atomic-create")
	if err != nil {
		t.Fatalf("建 cipher 失败: %v", err)
	}
	cipherText, err := cipher.Encrypt("test-native-key")
	if err != nil {
		t.Fatalf("加密测试密钥失败: %v", err)
	}
	if err := db.Create(&model.Channel{ID: "ch-native", Name: "AnyModelX", BaseURL: fixture.server.URL, Enabled: true}).Error; err != nil {
		t.Fatalf("写渠道失败: %v", err)
	}
	if err := db.Create(&model.ChannelCredential{
		ID: "cred-native", ChannelID: "ch-native", Name: "测试密钥", APIKeyCipher: cipherText,
		APIFormat: MidjourneyNativeAPIFormat, Enabled: true,
	}).Error; err != nil {
		t.Fatalf("写密钥失败: %v", err)
	}

	addr := strings.TrimPrefix(fixture.server.URL, "http://")
	downloader := NewRemoteDownloadService()
	downloader.client.Transport = &http.Transport{
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, addr)
		},
	}
	t.Cleanup(downloader.client.CloseIdleConnections)
	storage := NewStorageService(db, NewWebdavService(db))
	svc.settings = NewGenerationJobSettingsService(db)
	svc.credits = NewCreditService(db)
	svc.storage = storage
	svc.imports = NewImportService(db, storage, downloader, nil)
	svc.proxy = NewProxyService(NewChannelService(db, cipher))

	headers, _ := json.Marshal(http.Header{"Authorization": []string{"Bearer " + ManagedKeyPlaceholder}})
	job.Kind, job.UserRole = model.JobKindImage, "admin"
	job.Model = "mj_imagine"
	job.TargetURL, job.Method = fixture.server.URL+"/v1/midjourney/tasks", http.MethodPost
	job.CredentialID, job.ContentType = "cred-native", "application/json"
	job.HeadersJSON = headers
	job.BodyBytes = []byte(`{"model":"midjourney","prompt":` + mustJSONString(prompt) + `,"mode":"fast"}`)
	job.MidjourneyMode = "fast"
	if err := db.Save(job).Error; err != nil {
		t.Fatalf("保存任务失败: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return svc, job, ctx, cancel
}

func mustJSONString(value string) string {
	raw, _ := json.Marshal(value)
	return string(raw)
}

func runNativeJob(t *testing.T, svc *GenerationJobService, job *model.GenerationJob, ctx context.Context, cancel context.CancelFunc) {
	t.Helper()
	svc.running = 1
	svc.perUser = map[string]int{job.UserID: 1}
	svc.cancels = map[string]context.CancelFunc{job.ID: cancel}
	done := make(chan struct{})
	go func() {
		defer close(done)
		svc.runJob(ctx, cancel, job.ID, job.UserID, GenerationJobSettings{PollIntervalSeconds: 1, RunTimeoutSeconds: 30}.Normalize())
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("runJob 未结束")
	}
}

func TestNativeMidjourneyJobLifecycleAndActions(t *testing.T) {
	fixture := newNativeMJFixture(t)
	svc, job, ctx, cancel := wireNativeExecution(t, fixture, "a cat --hd --v 8.2")
	runNativeJob(t, svc, job, ctx, cancel)

	status, refunded, settled := jobStatusAndCredit(t, svc.db, job.ID)
	if status != model.JobStatusSucceeded || refunded || !settled {
		t.Fatalf("原生任务应成功结算，实际 status=%s refunded=%v settled=%v", status, refunded, settled)
	}
	if fixture.createCalls.Load() != 1 || fixture.pollCalls.Load() != 2 {
		t.Fatalf("提交/轮询次数 = %d/%d，期望 1/2", fixture.createCalls.Load(), fixture.pollCalls.Load())
	}
	if auth := fixture.lastAuth.Load(); auth != "Bearer test-native-key" {
		t.Fatalf("应注入 Bearer 渠道密钥，实际 %v", auth)
	}
	var createBody map[string]any
	if err := json.Unmarshal([]byte(fixture.lastCreate.Load().(string)), &createBody); err != nil {
		t.Fatalf("上游提交 body 解析失败: %v", err)
	}
	if createBody["model"] != "midjourney" || createBody["mode"] != "fast" || createBody["prompt"] != "a cat --hd --v 8.2" {
		t.Fatalf("上游提交 body = %v", createBody)
	}
	if fixture.imgCalls.Load() != 5 {
		t.Fatalf("应转存 4 张单图 + 1 张四宫格，实际下载 %d 次", fixture.imgCalls.Load())
	}

	var stored model.GenerationJob
	if err := svc.db.Where("id = ?", job.ID).First(&stored).Error; err != nil {
		t.Fatalf("读任务失败: %v", err)
	}
	if stored.UpstreamTaskID != "task_img" {
		t.Fatalf("上游任务号 = %q", stored.UpstreamTaskID)
	}
	var result struct {
		MJ struct {
			TaskID  string `json:"taskId"`
			Buttons []struct {
				CustomID  string `json:"customId"`
				Label     string `json:"label"`
				Operation string `json:"operation"`
			} `json:"buttons"`
		} `json:"mj"`
	}
	if err := json.Unmarshal(stored.ResultJSON, &result); err != nil {
		t.Fatalf("解析 result_json 失败: %v（%s）", err, string(stored.ResultJSON))
	}
	if result.MJ.TaskID != "task_img" || len(result.MJ.Buttons) != 2 {
		t.Fatalf("result_json 动作信息 = %+v", result.MJ)
	}
	if result.MJ.Buttons[0].Operation != "upsample" || result.MJ.Buttons[1].Operation != "upscale_hd" {
		t.Fatalf("按钮 operation = %+v", result.MJ.Buttons)
	}
	var storedItems []GenerationJobItem
	if err := json.Unmarshal(stored.ResultStorageKeys, &storedItems); err != nil {
		t.Fatalf("解析 result_storage_keys 失败: %v", err)
	}
	if len(storedItems) != 5 {
		t.Fatalf("结果项应为 4 张单图 + 1 张四宫格，实际 %d", len(storedItems))
	}
	gridCount := 0
	for _, item := range storedItems {
		if item.Role == "grid" {
			gridCount++
		}
	}
	if gridCount != 1 {
		t.Fatalf("应恰好有 1 个 role=grid 的产物，实际 %d", gridCount)
	}

	// 继续执行一个动作任务：源任务就是上面的 task_img，操作来自源任务按钮。
	actionInput := CreateGenerationJobInput{
		UserID: job.UserID, UserRole: "admin", Kind: model.JobKindImage,
		Model: "mj_imagine", CredentialID: "cred-native",
		TargetURL: fixture.server.URL + "/v1/midjourney/tasks/task_img/actions", Method: "POST", ContentType: "application/json",
		Body: []byte(`{"model":"midjourney","action":"MJ::JOB::upsample::1::a","taskId":"task_img"}`),
	}
	actionView, err := svc.Create(actionInput)
	if err != nil {
		t.Fatalf("创建动作任务失败: %v", err)
	}
	actionJob := &model.GenerationJob{}
	if err := svc.db.Where("id = ?", actionView.ID).First(actionJob).Error; err != nil {
		t.Fatalf("读动作任务失败: %v", err)
	}
	// 正常由调度器认领后置为 running；这里直接跑 runJob，需要与调度后的状态一致。
	if err := svc.db.Model(&model.GenerationJob{}).Where("id = ?", actionJob.ID).Update("status", model.JobStatusRunning).Error; err != nil {
		t.Fatalf("认领动作任务失败: %v", err)
	}
	actionJob.Status = model.JobStatusRunning
	actionCtx, actionCancel := context.WithCancel(context.Background())
	t.Cleanup(actionCancel)
	runNativeJob(t, svc, actionJob, actionCtx, actionCancel)

	if fixture.actionCalls.Load() != 1 {
		t.Fatalf("动作提交次数 = %d", fixture.actionCalls.Load())
	}
	var actionBody map[string]any
	if err := json.Unmarshal([]byte(fixture.lastAction.Load().(string)), &actionBody); err != nil {
		t.Fatalf("动作请求体解析失败: %v", err)
	}
	if actionBody["model"] != "midjourney" || actionBody["action"] != "MJ::JOB::upsample::1::a" {
		t.Fatalf("上游动作请求体 = %v", actionBody)
	}
	if _, ok := actionBody["taskId"]; ok {
		t.Fatalf("上游动作请求体不应带 taskId: %v", actionBody)
	}
	var actionStored model.GenerationJob
	if err := svc.db.Where("id = ?", actionJob.ID).First(&actionStored).Error; err != nil {
		t.Fatalf("读动作结果失败: %v", err)
	}
	status, refunded, settled = jobStatusAndCredit(t, svc.db, actionJob.ID)
	// 动作任务走管理员调试路径（不扣平台点数），没有消费流水，因此 settled 为 false 属正常。
	if status != model.JobStatusSucceeded || refunded || !actionStored.ChargeSkipped {
		t.Fatalf("动作任务应成功，实际 status=%s refunded=%v settled=%v", status, refunded, settled)
	}
	if actionStored.UpstreamTaskID != "task_u1" {
		t.Fatalf("动作新任务号 = %q", actionStored.UpstreamTaskID)
	}
	if !strings.Contains(string(actionStored.ResultJSON), "upscale_hd") || !strings.Contains(string(actionStored.ResultJSON), "task_u1") {
		t.Fatalf("动作结果应保存新任务号与下一级按钮: %s", string(actionStored.ResultJSON))
	}
}

func TestNativeMidjourneyRequiresReviewStopsAndRefunds(t *testing.T) {
	fixture := newNativeMJFixture(t)
	svc, job, ctx, cancel := wireNativeExecution(t, fixture, "please review this")
	runNativeJob(t, svc, job, ctx, cancel)

	status, refunded, _ := jobStatusAndCredit(t, svc.db, job.ID)
	if status != model.JobStatusFailed || !refunded {
		t.Fatalf("REQUIRES_REVIEW 应停止轮询并退款，实际 status=%s refunded=%v", status, refunded)
	}
	if fixture.createCalls.Load() != 1 || fixture.pollCalls.Load() != 1 {
		t.Fatalf("REQUIRES_REVIEW 后不得自动重发/继续轮询，实际 create=%d poll=%d", fixture.createCalls.Load(), fixture.pollCalls.Load())
	}
	var stored model.GenerationJob
	if err := svc.db.Where("id = ?", job.ID).First(&stored).Error; err != nil {
		t.Fatalf("读任务失败: %v", err)
	}
	if stored.UpstreamTaskID != "task_review" {
		t.Fatalf("应保留上游任务号，实际 %q", stored.UpstreamTaskID)
	}
	if !strings.Contains(stored.ErrorMessage, "REQUIRES_REVIEW") && !strings.Contains(stored.ErrorMessage, "待确认") {
		t.Fatalf("失败文案应说明结果待确认: %q", stored.ErrorMessage)
	}
	if !strings.Contains(stored.ErrorMessage, "task_review") {
		t.Fatalf("失败文案应包含上游任务号，供用户联系管理员核对: %q", stored.ErrorMessage)
	}
	view := jobView(&stored)
	if view.ReviewTaskID != "task_review" {
		t.Fatalf("REQUIRES_REVIEW 任务视图应返回 reviewTaskId=task_review，实际 %q", view.ReviewTaskID)
	}
	if files, resources := countArtifacts(t, svc.db, job.UserID); files != 0 || resources != 0 {
		t.Fatalf("待确认任务不应留下产物: files=%d resources=%d", files, resources)
	}
	if fixture.imgCalls.Load() != 0 {
		t.Fatalf("待确认任务不应下载图片: %d", fixture.imgCalls.Load())
	}
}

func TestJobViewReviewTaskIDOnlyForRequiresReview(t *testing.T) {
	review := &model.GenerationJob{
		Status: model.JobStatusFailed, UpstreamTaskID: "task_review_1",
		ErrorMessage: "任务结果待确认（REQUIRES_REVIEW）：任务号 task_review_1，请保留任务号并联系管理员核对，不要重复提交",
	}
	if got := jobView(review).ReviewTaskID; got != "task_review_1" {
		t.Fatalf("REQUIRES_REVIEW 任务应返回任务号，实际 %q", got)
	}
	otherFailed := &model.GenerationJob{Status: model.JobStatusFailed, UpstreamTaskID: "task_other", ErrorMessage: "上游返回失败"}
	if got := jobView(otherFailed).ReviewTaskID; got != "" {
		t.Fatalf("其它失败任务不应暴露上游任务号，实际 %q", got)
	}
	succeeded := &model.GenerationJob{Status: model.JobStatusSucceeded, UpstreamTaskID: "task_ok", ErrorMessage: ""}
	if got := jobView(succeeded).ReviewTaskID; got != "" {
		t.Fatalf("成功任务不应返回 reviewTaskId，实际 %q", got)
	}
}
