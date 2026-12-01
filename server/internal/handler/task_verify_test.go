package handler

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/png"
	"strings"
	"testing"
)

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

func TestTaskContentURL(t *testing.T) {
	if got := taskContentURL("https://api.example.com/v1/videos/task-1"); got != "https://api.example.com/v1/videos/task-1/content" {
		t.Fatalf("taskContentURL = %q", got)
	}
	if got := taskContentURL("https://api.example.com/v1/images/tasks/task-1"); got != "" {
		t.Fatalf("image task should not have content URL: %q", got)
	}
}

func TestCompletedResultDataDetection(t *testing.T) {
	if urls := findResultURLs(map[string]any{"status": "completed"}); len(urls) != 0 {
		t.Fatalf("expected no result, got %v", urls)
	}
	urls := findResultURLs(map[string]any{"status": "completed", "data": []any{map[string]any{"b64_json": "aGVsbG8="}}})
	if len(urls) != 1 || !strings.HasPrefix(urls[0], "data:") {
		t.Fatalf("b64 result not detected: %v", urls)
	}
	if sourceURLReachable("data:image/png;base64,aGVsbG8=", "image") {
		t.Fatal("non-image base64 must be unavailable")
	}
	if sourceURLReachable("data:image/png;base64,$$$", "image") {
		t.Fatal("invalid base64 data URL should be unavailable")
	}
	pngData := validPNGDataURL(t)
	if !sourceURLReachable(pngData, "image") {
		t.Fatal("valid PNG data URL should be reachable")
	}
}
func validPNGDataURL(t *testing.T) string {
	t.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buffer.Bytes())
}

func TestValidMediaBytes(t *testing.T) {
	if validMediaBytes([]byte("hello"), "image", "") {
		t.Fatal("text must not be image")
	}
	if validMediaBytes([]byte("<html>error</html>"), "video", "video/mp4") {
		t.Fatal("html with video content-type must not be video")
	}
	pngData := make([]byte, 0)
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	pngData = buffer.Bytes()
	if !validMediaBytes(pngData, "image", "image/png") {
		t.Fatal("valid PNG not recognized")
	}
	mp4 := []byte{0, 0, 0, 24, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}
	if !validMediaBytes(mp4, "video", "video/mp4") {
		t.Fatal("valid MP4 header not recognized")
	}
}

func TestTaskRetryRequestUsesImagePollPath(t *testing.T) {
	target, body := taskRetryRequest("https://api.example.com/v1/images/tasks/task-1", "https://api.example.com/v1/images/generations", "gpt-image-2", "task-1")
	if target != "https://api.example.com/v1/images/generations" {
		t.Fatalf("retry target = %q", target)
	}
	if !strings.Contains(string(body), `"model":"gpt-image-2"`) || !strings.Contains(string(body), `"task_id":"task-1"`) {
		t.Fatalf("retry body = %s", body)
	}
}
