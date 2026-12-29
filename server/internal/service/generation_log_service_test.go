package service

import (
	"encoding/json"
	"testing"
	"time"
)

func TestRestoreImageSubmissionWithRetryContext(t *testing.T) {
	for _, tc := range []struct{ status, phase, submitID, want string }{
		{"creating", "preparing", "first", "creating"},
		{"creating", "submitting", "second", "creating"},
		{"creating", "submitting", "", "failed"},
		{"failed", "submitting", "ended", "failed"},
	} {
		t.Run(tc.status+"-"+tc.phase+"-"+tc.submitID, func(t *testing.T) {
			log := map[string]any{"id": "log", "items": []any{map[string]any{
				"id": "item", "status": tc.status, "submissionPhase": tc.phase, "syncPending": false,
				"requestMeta":  map[string]any{"submitId": tc.submitID},
				"retryContext": map[string]any{"kind": "mask", "prompt": "改背景", "mask": map[string]any{"storageKey": "mask-key"}},
			}}}
			raw, err := json.Marshal(CompactLogTraces(log))
			if err != nil {
				t.Fatal(err)
			}
			var saved map[string]any
			if err := json.Unmarshal(raw, &saved); err != nil {
				t.Fatal(err)
			}
			restored := NewGenerationLogService(nil).restoreOneLog(saved, nil, nil)
			item := restored["items"].([]any)[0].(map[string]any)
			if item["status"] != tc.want || item["submissionPhase"] != tc.phase || item["requestMeta"].(map[string]any)["submitId"] != tc.submitID {
				t.Fatalf("want %s, got %+v", tc.want, item)
			}
			input := item["retryContext"].(map[string]any)
			if input["prompt"] != "改背景" || input["mask"].(map[string]any)["storageKey"] != "mask-key" {
				t.Fatalf("lost retry context: %+v", input)
			}
		})
	}
}

func TestRestoreImageCancelPendingIsNotFailure(t *testing.T) {
	for _, status := range []string{"waiting", "failed"} {
		item := map[string]any{
			"id": "item", "status": status, "jobId": "j", "cancelPending": true, "error": "取消确认失败",
		}
		log := map[string]any{"id": "log", "items": []any{item}}
		restored := NewGenerationLogService(nil).restoreOneLog(CompactLogTraces(log), nil, nil)
		got := restored["items"].([]any)[0].(map[string]any)
		if got["status"] != status || got["jobId"] != "j" {
			t.Fatalf("unexpected %s result: %+v", status, got)
		}
		if status == "waiting" && (got["cancelPending"] != true || got["error"] != nil || got["notice"] != "取消确认失败") {
			t.Fatalf("lost pending cancellation: %+v", got)
		}
	}
}

func TestRestoreMediaLogStatus(t *testing.T) {
	s := NewGenerationLogService(nil)
	log := map[string]any{
		"videos": []any{map[string]any{"status": "success"}},
		"files":  []any{map[string]any{"status": "failed"}},
		"audios": []any{map[string]any{"status": "pending", "cancelPending": true, "jobId": "a"}},
	}
	got := s.restoreOneLog(CompactLogTraces(log), nil, nil)
	if got["status"] != "生成中" || got["successCount"] != 1 || got["failCount"] != 1 {
		t.Fatalf("media status not restored: %+v", got)
	}
	log["audios"] = []any{map[string]any{"status": "success"}}
	got = s.restoreOneLog(log, nil, nil)
	if got["status"] != "成功" || got["successCount"] != 2 || got["failCount"] != 1 {
		t.Fatalf("completed media status not restored: %+v", got)
	}
}

func TestNormalizeImageLogItemKeepsRecentSyncPending(t *testing.T) {
	item := map[string]any{
		"id":            "slot",
		"status":        "creating",
		"syncPending":   true,
		"taskCreatedAt": float64(time.Now().Add(-time.Minute).UnixMilli()),
	}
	if got := normalizeImageLogItem(item); got["status"] != "creating" {
		t.Fatalf("recent sync pending should stay creating, got %v", got["status"])
	}
}

func TestNormalizeImageLogItemFailsStaleOrUnknownPending(t *testing.T) {
	stale := map[string]any{
		"id":            "slot",
		"status":        "creating",
		"syncPending":   true,
		"taskCreatedAt": float64(time.Now().Add(-syncImagePendingTTL - time.Minute).UnixMilli()),
	}
	if got := normalizeImageLogItem(stale); got["status"] != "failed" {
		t.Fatalf("stale sync pending should fail, got %v", got["status"])
	}
	noMarker := map[string]any{"id": "slot", "status": "creating", "taskCreatedAt": float64(time.Now().UnixMilli())}
	if got := normalizeImageLogItem(noMarker); got["status"] != "failed" {
		t.Fatalf("pending without marker should fail, got %v", got["status"])
	}
}
