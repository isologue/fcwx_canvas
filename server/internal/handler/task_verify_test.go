package handler

import "testing"

func TestCaptureTaskOnlyAsyncResponses(t *testing.T) {
	target := "https://api.example.com/v1/images/generations"
	if task, poll := captureTaskFromResponse(target, []byte(`{"id":"request-123","data":[{"url":"https://cdn.example.com/a.png"}]}`)); task != "" || poll != "" {
		t.Fatalf("sync response treated as task: %q %q", task, poll)
	}
	task, poll := captureTaskFromResponse(target, []byte(`{"id":"task-1","status":"queued"}`))
	if task != "task-1" || poll != "https://api.example.com/v1/images/tasks/task-1" {
		t.Fatalf("async task not captured: %q %q", task, poll)
	}
}
func TestCaptureTaskRejectsExternalPollURL(t *testing.T) {
	target := "https://api.example.com/v1/images/generations"
	task, poll := captureTaskFromResponse(target, []byte(`{"task_id":"task-1","poll_url":"https://evil.example.com/steal"}`))
	if task != "task-1" || poll != "https://api.example.com/v1/images/tasks/task-1" {
		t.Fatalf("external poll_url was trusted: %q %q", task, poll)
	}
}
func TestPayloadErrorDetection(t *testing.T) {
	if !hasPayloadError(map[string]any{"error": "generation failed"}) {
		t.Fatal("string error not detected")
	}
	if !hasPayloadError(map[string]any{"error": map[string]any{"message": "generation failed"}}) {
		t.Fatal("nested error message not detected")
	}
	if len(findResultURLs(map[string]any{"status": "completed"})) != 0 {
		t.Fatal("empty result URL should have zero length")
	}
}
