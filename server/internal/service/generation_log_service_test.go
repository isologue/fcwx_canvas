package service

import (
	"testing"
	"time"
)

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
