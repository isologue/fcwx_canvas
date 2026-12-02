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
	if validMediaBytes([]byte{0, 0, 0, 24, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}, "video", "video/mp4") {
		t.Fatal("header-only MP4 must not be playable")
	}
	if !validMediaBytes(makeMP4(), "video", "video/mp4") {
		t.Fatal("MP4 with media boxes not recognized")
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

func makeMP4() []byte {
	box := func(name string, payload []byte) []byte {
		size := 8 + len(payload)
		out := []byte{byte(size >> 24), byte(size >> 16), byte(size >> 8), byte(size)}
		out = append(out, []byte(name)...)
		return append(out, payload...)
	}
	data := box("ftyp", []byte("isom\x00\x00\x00\x00"))
	data = append(data, box("mdat", make([]byte, 32))...)
	return append(data, box("moov", make([]byte, 16))...)
}

func TestGeminiResultsExtraction(t *testing.T) {
	imagePayload := map[string]any{
		"done": true,
		"response": map[string]any{
			"candidates": []any{map[string]any{
				"content": map[string]any{
					"parts": []any{map[string]any{
						"inlineData": map[string]any{"mimeType": "image/png", "data": strings.TrimPrefix(validPNGDataURL(t), "data:image/png;base64,")},
					}},
				},
			}},
		},
	}
	urls := findResultURLs(imagePayload)
	if len(urls) != 1 || !sourceURLReachable(urls[0], "image") {
		t.Fatalf("Gemini inline image not recognized: %v", urls)
	}
	videoPayload := map[string]any{
		"done": true,
		"response": map[string]any{
			"generateVideoResponse": map[string]any{
				"generatedSamples": []any{map[string]any{"video": map[string]any{"uri": "https://generativelanguage.googleapis.com/v1beta/files/abc"}}},
			},
		},
	}
	urls = findResultURLs(videoPayload)
	if len(urls) != 1 || !isGeminiResultURL(urls[0]) {
		t.Fatalf("Gemini video uri not recognized: %v", urls)
	}
}

func TestGeminiResultURLTrust(t *testing.T) {
	if !isGeminiResultURL("https://generativelanguage.googleapis.com/v1beta/files/abc") {
		t.Fatal("valid Gemini file URL rejected")
	}
	if isGeminiResultURL("https://evil.example/files/expired.mp4") {
		t.Fatal("external /files/ URL trusted")
	}
	if isGeminiResultURL("https://generativelanguage.googleapis.com/v1beta/other/abc") {
		t.Fatal("Gemini non-file path trusted")
	}
}

func TestResponseLooksTruncated(t *testing.T) {
	if !responseLooksTruncated(206, "bytes 0-15/100", "", 16, 32) {
		t.Fatal("partial content not recognized as truncated")
	}
	if !responseLooksTruncated(200, "", "100", 16, 32) {
		t.Fatal("content-length mismatch not recognized as truncated")
	}
	if responseLooksTruncated(200, "", "16", 16, 32) {
		t.Fatal("complete response marked truncated")
	}
}

func TestDefinitelyNotMedia(t *testing.T) {
	if !definitelyNotMedia([]byte("<html>error</html>"), "text/html") {
		t.Fatal("HTML should be definitely not media")
	}
	if !definitelyNotMedia([]byte("{\"error\":\"x\"}"), "application/json") {
		t.Fatal("JSON should be definitely not media")
	}
	if definitelyNotMedia([]byte("\x89PNG\r\n\x1a\n"), "image/png") {
		t.Fatal("PNG magic should not be classified as non-media")
	}
}

func TestResponseTruncatedAtLimitWithoutLength(t *testing.T) {
	// 200、无 Content-Length、刚好读满上限：不能证明完整，必须按“无法判断”处理。
	if !responseLooksTruncated(200, "", "", 1024, 1024) {
		t.Fatal("limit-reaching response must be treated as inconclusive")
	}
	// 有 Content-Length 且刚好等于读取量，说明完整。
	if responseLooksTruncated(200, "", "1024", 1024, 1024) {
		t.Fatal("complete length-delimited response marked truncated")
	}
}
