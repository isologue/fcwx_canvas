package mediapayload

import "testing"

func TestCaptureTaskMidjourneySubmit(t *testing.T) {
	payload := []byte(`{"code":1,"description":"Submit success","result":"1765520300123456"}`)
	for _, target := range []string{
		"https://api2.duolapi.cn/mj/submit/imagine",
		"https://api2.duolapi.cn/mj/submit/action",
	} {
		taskID, pollURL := CaptureTask(target, payload)
		if taskID != "1765520300123456" {
			t.Fatalf("%s: 任务号 = %q", target, taskID)
		}
		if want := "https://api2.duolapi.cn/mj/task/1765520300123456/fetch"; pollURL != want {
			t.Fatalf("%s: 轮询地址 = %q，期望 %q", target, pollURL, want)
		}
	}
}

func TestCaptureTaskMidjourneyFailureReturnsEmpty(t *testing.T) {
	payload := []byte(`{"code":4,"description":"banned prompt","result":null}`)
	taskID, pollURL := CaptureTask("https://api2.duolapi.cn/mj/submit/imagine", payload)
	if taskID != "" || pollURL != "" {
		t.Fatalf("失败响应不应识别为异步任务: taskID=%q pollURL=%q", taskID, pollURL)
	}
}

func TestMidjourneyStatusGroup(t *testing.T) {
	cases := map[string]string{
		"SUCCESS":     "succeeded",
		"IN_PROGRESS": "pending",
		"SUBMITTED":   "pending",
		"NOT_START":   "pending",
		"FAILURE":     "failed",
		"MODAL":       "failed",
	}
	for status, want := range cases {
		if got := TaskStatusGroup(FindTaskStatus(map[string]any{"status": status})); got != want {
			t.Fatalf("状态 %q 分组 = %q，期望 %q", status, got, want)
		}
	}
}

func TestFindResultURLsMidjourney(t *testing.T) {
	single := map[string]any{"id": "1", "status": "SUCCESS", "imageUrl": "https://cdn.example.com/a.png"}
	urls := FindResultURLs(single)
	if len(urls) != 1 || urls[0] != "https://cdn.example.com/a.png" {
		t.Fatalf("imageUrl 解析结果 = %v", urls)
	}
	multi := map[string]any{"id": "1", "status": "SUCCESS", "imageUrls": []any{"https://cdn.example.com/1.png", "https://cdn.example.com/2.png"}}
	if urls := FindResultURLs(multi); len(urls) != 2 {
		t.Fatalf("imageUrls 解析结果 = %v", urls)
	}
}

func TestMidjourneyErrors(t *testing.T) {
	submitFail := map[string]any{"code": float64(4), "description": "banned prompt", "result": nil}
	if !HasPayloadError(submitFail) {
		t.Fatalf("提交失败应识别为错误")
	}
	if got := PayloadError(submitFail); got != "banned prompt" {
		t.Fatalf("提交失败文案 = %q", got)
	}
	pollFail := map[string]any{"id": "1", "status": "FAILURE", "description": "/imagine prompt cat", "failReason": "生成失败: 内容违规"}
	if got := PayloadError(pollFail); got != "生成失败: 内容违规" {
		t.Fatalf("轮询失败文案 = %q", got)
	}
	success := map[string]any{"code": float64(1), "description": "Submit success", "result": "123"}
	if HasPayloadError(success) {
		t.Fatalf("成功提交不应识别为错误")
	}
	successPoll := map[string]any{"id": "1", "status": "SUCCESS", "description": "/imagine prompt cat", "imageUrl": "https://cdn.example.com/a.png"}
	if HasPayloadError(successPoll) {
		t.Fatalf("轮询描述里的提示词不应被当成错误")
	}
}

func TestMidjourneyActions(t *testing.T) {
	payload := map[string]any{
		"id":     "1765520300123456",
		"status": "SUCCESS",
		"buttons": []any{
			map[string]any{"customId": "MJ::JOB::upsample::1::a1b2", "label": "U1"},
			map[string]any{"customId": "MJ::JOB::variation::2::a1b2", "label": "V2"},
		},
	}
	taskID, buttons := MidjourneyActions(payload)
	if taskID != "1765520300123456" || len(buttons) != 2 {
		t.Fatalf("动作解析 = taskID %q buttons %v", taskID, buttons)
	}
	if buttons[0].CustomID != "MJ::JOB::upsample::1::a1b2" || buttons[0].Label != "U1" {
		t.Fatalf("按钮内容 = %+v", buttons[0])
	}
}

func TestNonMidjourneyCodeEnvelopeNotTreatedAsError(t *testing.T) {
	// 其它协议常见的 {code:0, result:{...}} 不能被误判成 MJ 失败。
	payload := map[string]any{"code": float64(0), "result": map[string]any{"url": "https://cdn.example.com/a.png"}}
	if HasPayloadError(payload) {
		t.Fatalf("其它协议的 code=0 成功信封被误判成错误")
	}
}
