package service

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func cloneReviewLog(value map[string]any) map[string]any {
	raw, _ := json.Marshal(value)
	var result map[string]any
	_ = json.Unmarshal(raw, &result)
	return result
}

func reviewLogEntry(id, field, status string) map[string]any {
	meta := "meta"
	if field == "items" {
		meta = "requestMeta"
	}
	return map[string]any{"id": id, "status": status, "jobId": "job-" + id, "storageKey": "key-" + id, meta: map[string]any{"submitId": "submit-" + id}}
}

func TestRound104LogMergePreservesBothPages(t *testing.T) {
	for _, pair := range [][2]string{{"items", "items"}, {"items", "videos"}, {"videos", "audios"}, {"audios", "files"}, {"files", "items"}} {
		t.Run(pair[0]+"-"+pair[1], func(t *testing.T) {
			base := map[string]any{"id": "A", "items": []any{reviewLogEntry("initial", "items", "success")}}
			a, b := cloneReviewLog(base), cloneReviewLog(base)
			a[pair[0]] = append(logEntries(a[pair[0]]), reviewLogEntry("first", pair[0], "success"))
			b[pair[1]] = append(logEntries(b[pair[1]]), reviewLogEntry("second", pair[1], "success"))
			current, err := mergeGenerationLog(cloneReviewLog(base), base, a)
			if err != nil {
				t.Fatal(err)
			}
			merged, err := mergeGenerationLog(current, base, b)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal(merged)
			for _, id := range []string{"initial", "first", "second"} {
				found := false
				for _, field := range []string{"items", "videos", "audios", "files"} {
					for _, value := range logEntries(merged[field]) {
						if value.(map[string]any)["id"] == id {
							found = true
						}
					}
				}
				if !found {
					t.Fatalf("lost %s: %s", id, raw)
				}
			}
		})
	}
}

func logEntries(value any) []any { list, _ := value.([]any); return list }

func TestRound104LogMergeRejectsDeletedAndNewOperations(t *testing.T) {
	base := map[string]any{"id": "A", "items": []any{reviewLogEntry("initial", "items", "waiting")}}
	if _, err := mergeGenerationLog(nil, base, cloneReviewLog(base)); !errors.Is(err, ErrGenerationLogConflict) {
		t.Fatalf("revived deleted log: %v", err)
	}
	for _, field := range []string{"status", "jobId", "taskCreatedAt", "requestMeta"} {
		t.Run(field, func(t *testing.T) {
			current, next := cloneReviewLog(base), cloneReviewLog(base)
			stored := current["items"].([]any)[0].(map[string]any)
			switch field {
			case "requestMeta":
				stored[field] = map[string]any{"submitId": "new-operation"}
			case "status":
				stored[field] = "success"
			default:
				stored[field] = "new-operation"
			}
			incoming := next["items"].([]any)[0].(map[string]any)
			incoming["status"], incoming["progress"] = "failed", 10.0
			if _, err := mergeGenerationLog(current, base, next); !errors.Is(err, ErrGenerationLogConflict) {
				t.Fatalf("overwrote %s: %v", field, err)
			}
		})
	}
}

func TestRound104DeleteChecksPersistedTasksInOtherPages(t *testing.T) {
	for _, field := range []string{"items", "videos", "files", "audios"} {
		for _, status := range []string{"creating", "waiting", "rendering", "pending", "success", "failed"} {
			log := map[string]any{field: []any{map[string]any{"id": "target", "status": status}}}
			want := field == "items" && status != "success" && status != "failed" || field != "items" && status == "pending"
			if generationLogBusy(log) != want {
				t.Fatalf("wrong deletion gate %s/%s", field, status)
			}
		}
	}
}

// 可选真实 Postgres 回归，使用独立临时 schema，不读写现有账号、任务或计费数据。
func TestRound104LogStorePostgres(t *testing.T) {
	dsn := os.Getenv("FCWX_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("FCWX_TEST_POSTGRES_DSN not set")
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	defer sqlDB.Close()
	schema := fmt.Sprintf("review104_%d", time.Now().UnixNano())
	if err := db.Exec("CREATE SCHEMA " + schema).Error; err != nil {
		t.Fatal(err)
	}
	defer db.Exec("DROP SCHEMA " + schema + " CASCADE")
	config, err := pgx.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	config.RuntimeParams["search_path"] = schema
	connections := stdlib.OpenDB(*config)
	defer connections.Close()
	db, err = gorm.Open(postgres.New(postgres.Config{Conn: connections}), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE TABLE user_generation_logs (user_id text, kind text, data_json jsonb NOT NULL, updated_at timestamptz, PRIMARY KEY(user_id, kind))`).Error; err != nil {
		t.Fatal(err)
	}
	s := NewGenerationLogService(db)
	base := map[string]any{"id": "A", "items": []any{reviewLogEntry("initial", "items", "success")}}
	if err := s.UpsertLog("test", "image", cloneReviewLog(base), nil); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for _, id := range []string{"first", "second"} {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			next := cloneReviewLog(base)
			next["items"] = append(next["items"].([]any), reviewLogEntry(id, "items", "success"))
			if err := s.UpsertLog("test", "image", next, cloneReviewLog(base)); err != nil {
				t.Error(err)
			}
		}(id)
	}
	wg.Wait()
	var raw string
	if err := db.Raw(`SELECT data_json::text FROM user_generation_logs WHERE user_id='test'`).Scan(&raw).Error; err != nil {
		t.Fatal(err)
	}
	var logs []map[string]any
	if err := json.Unmarshal([]byte(raw), &logs); err != nil {
		t.Fatal(err)
	}
	if len(logs) != 1 || len(logEntries(logs[0]["items"])) != 3 {
		t.Fatalf("lost results: %s", raw)
	}
	if err := s.RemoveLogs("test", "image", []string{"A"}); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertLog("test", "image", cloneReviewLog(base), base); !errors.Is(err, ErrGenerationLogConflict) {
		t.Fatalf("revived deleted: %v", err)
	}
}

func round105Result(id, field string) map[string]any {
	item := reviewLogEntry(id, field, "success")
	item["taskCreatedAt"] = float64(1000)
	if field == "items" {
		delete(item, "storageKey")
		item["progress"] = float64(100)
		item["image"] = map[string]any{
			"id": "image-" + id, "storageKey": "key-" + id, "dataUrl": "/go-api/user/files/key-" + id,
			"width": float64(1024), "height": float64(768), "bytes": float64(2048),
			"mimeType": "image/png", "durationMs": float64(1200), "caption": "保留图片附加字段",
		}
	} else {
		item["url"] = "/go-api/user/files/key-" + id
	}
	return item
}

func round105Entry(t *testing.T, log map[string]any, field, id string) map[string]any {
	t.Helper()
	for _, value := range logEntries(log[field]) {
		if item, ok := value.(map[string]any); ok && item["id"] == id {
			return item
		}
	}
	t.Fatalf("missing %s/%s: %+v", field, id, log)
	return nil
}

// 与 UpsertLog 的纯数据路径一致：压缩、三方合并、统计、JSON 往返；不冒充真实 SQL 验证。
func round105Persist(t *testing.T, current, base, next map[string]any) map[string]any {
	t.Helper()
	merged, err := mergeGenerationLog(cloneReviewLog(current), CompactLogTraces(cloneReviewLog(base)), CompactLogTraces(cloneReviewLog(next)))
	if err != nil {
		t.Fatal(err)
	}
	return cloneReviewLog(finalizeImageLog(merged, logEntries(merged["items"])))
}

func round105Restore(log map[string]any) map[string]any {
	resources := map[string]*logResource{}
	for _, image := range logImages(log) {
		if key, ok := image["storageKey"].(string); ok && key != "" {
			resources[key] = &logResource{StorageKey: key, HasFile: true, Bytes: 2048, MimeType: "image/png"}
		}
	}
	return cloneReviewLog(NewGenerationLogService(nil).restoreOneLog(cloneReviewLog(log), resources, nil))
}

func round105Preview(log map[string]any) map[string]any {
	page := cloneReviewLog(log)
	for _, image := range logImages(page) {
		if key, ok := image["storageKey"].(string); ok && key != "" {
			image["dataUrl"] = "/go-api/user/files/" + key + "?preview=loaded"
		}
	}
	return page
}

func TestRound105PersistentImagesOnlyDiscardPresentation(t *testing.T) {
	for _, key := range []string{"key-initial", "", "missing"} {
		t.Run(key, func(t *testing.T) {
			item := round105Result("initial", "items")
			image := item["image"].(map[string]any)
			image["storageKey"], image["resourceDeleted"] = key, true
			if key == "missing" {
				delete(image, "storageKey")
			}
			log := map[string]any{"id": "A", "items": []any{item}, "images": []any{cloneReviewLog(image)}, "custom": "保留会话字段"}
			before, want := cloneReviewLog(log), cloneReviewLog(log)
			if key == "key-initial" {
				for _, expected := range logImages(want) {
					expected["dataUrl"] = ""
					delete(expected, "resourceDeleted")
				}
			}
			got := persistentGenerationLog(log)
			if !reflect.DeepEqual(got, want) || !reflect.DeepEqual(log, before) {
				t.Fatalf("normalization lost persistent fields or mutated input: got=%+v want=%+v input=%+v", got, want, log)
			}
			if compacted := compactLogList([]any{cloneReviewLog(log)})[0]; !reflect.DeepEqual(compacted, want) {
				t.Fatalf("bulk save differs: %+v", compacted)
			}
		})
	}
}

func TestRound105RestoredPreviewAllowsFourKindsOfAppend(t *testing.T) {
	for _, field := range []string{"items", "videos", "audios", "files"} {
		t.Run(field, func(t *testing.T) {
			current := round105Persist(t, nil, nil, map[string]any{"id": "A", "items": []any{round105Result("initial", "items")}})
			initial := cloneReviewLog(round105Entry(t, current, "items", "initial"))
			base := round105Restore(current)
			image := round105Entry(t, base, "items", "initial")["image"].(map[string]any)
			if image["dataUrl"] != "" || image["resourceDeleted"] != false {
				t.Fatalf("did not exercise real GET restoration with a live resource: %+v", image)
			}
			page := round105Preview(base)
			meta := "meta"
			status := "pending"
			if field == "items" {
				meta, status = "requestMeta", "creating"
			}
			page[field] = append(logEntries(page[field]), map[string]any{"id": "next", "status": status, "submissionPhase": "preparing", meta: map[string]any{"submitId": "submit-next"}})
			for _, phase := range []string{"preparing", "submitting", "success"} {
				entry := round105Entry(t, page, field, "next")
				if phase == "success" {
					for key := range entry {
						delete(entry, key)
					}
					for key, value := range round105Result("next", field) {
						entry[key] = value
					}
				} else {
					entry["submissionPhase"] = phase
				}
				page = cloneReviewLog(finalizeImageLog(page, logEntries(page["items"])))
				current = round105Persist(t, current, base, page)
				if !reflect.DeepEqual(round105Entry(t, current, "items", "initial"), initial) {
					t.Fatalf("%s changed the old nested image: %+v", phase, current)
				}
				// 本页基线是提交的快照，不是自动采纳整个服务端合并结果。
				base, page = cloneReviewLog(page), cloneReviewLog(page)
			}
			want := round105Result("next", field)
			if field == "items" {
				want["image"].(map[string]any)["dataUrl"] = ""
			}
			if !reflect.DeepEqual(round105Entry(t, current, field, "next"), want) || current["successCount"] != float64(2) || generationLogBusy(round105Restore(current)) {
				t.Fatalf("wrong persisted append: %+v", current)
			}
		})
	}
}

func TestRound105RestoredPreviewPreservesBothPages(t *testing.T) {
	for _, first := range []string{"items", "videos", "audios", "files"} {
		for _, second := range []string{"items", "videos", "audios", "files"} {
			for _, reverse := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s-%s/reverse=%v", first, second, reverse), func(t *testing.T) {
					initial := round105Persist(t, nil, nil, map[string]any{"id": "A", "items": []any{round105Result("initial", "items")}})
					bases := []map[string]any{round105Restore(initial), round105Restore(initial)}
					pages := []map[string]any{round105Preview(bases[0]), round105Preview(bases[1])}
					fields := []string{first, second}
					for i, field := range fields {
						pages[i][field] = append(logEntries(pages[i][field]), round105Result(fmt.Sprintf("page-%d", i), field))
					}
					order := []int{0, 1, 0, 1} // 还覆盖重复保存，不得多出重复条目。
					if reverse {
						order = []int{1, 0, 1, 0}
					}
					current := cloneReviewLog(initial)
					for _, i := range order {
						current = round105Persist(t, current, bases[i], pages[i])
					}
					want := cloneReviewLog(initial)
					for i, field := range fields {
						entry := round105Result(fmt.Sprintf("page-%d", i), field)
						if field == "items" {
							entry["image"].(map[string]any)["dataUrl"] = ""
						}
						want[field] = append(logEntries(want[field]), entry)
					}
					for _, field := range []string{"items", "videos", "audios", "files"} {
						if len(logEntries(current[field])) != len(logEntries(want[field])) {
							t.Fatalf("lost or duplicated %s: %+v", field, current)
						}
						for _, value := range logEntries(want[field]) {
							entry := value.(map[string]any)
							if !reflect.DeepEqual(round105Entry(t, current, field, entry["id"].(string)), entry) {
								t.Fatalf("overwrote %s: %+v", entry["id"], current)
							}
						}
					}
					if current["successCount"] != float64(3) || generationLogBusy(round105Restore(current)) {
						t.Fatalf("wrong final state: %+v", current)
					}
				})
			}
		}
	}
}

func TestRound105PreviewDoesNotAuthorizeIdentityConflicts(t *testing.T) {
	for _, key := range []string{"storageKey", "id", "width", "height", "bytes", "mimeType", "caption", "submitId", "jobId", "taskCreatedAt", "deleted-item", "deleted-log"} {
		t.Run(key, func(t *testing.T) {
			base := round105Restore(round105Persist(t, nil, nil, map[string]any{"id": "A", "items": []any{round105Result("initial", "items")}}))
			current, next := cloneReviewLog(base), round105Preview(base)
			stored, incoming := round105Entry(t, current, "items", "initial"), round105Entry(t, next, "items", "initial")
			incoming["progress"] = float64(99)
			switch key {
			case "submitId":
				stored["requestMeta"].(map[string]any)[key] = "new-operation"
			case "jobId":
				stored[key] = "new-operation"
			case "taskCreatedAt":
				stored[key] = float64(2000)
			case "deleted-item":
				current["items"] = []any{}
			case "deleted-log":
				current = nil
			case "width", "height", "bytes":
				stored["image"].(map[string]any)[key] = float64(4096)
				incoming["image"].(map[string]any)[key] = float64(8192)
			default:
				stored["image"].(map[string]any)[key] = "other-page"
				incoming["image"].(map[string]any)[key] = "this-page"
			}
			before := cloneReviewLog(current)
			if _, err := mergeGenerationLog(current, base, next); !errors.Is(err, ErrGenerationLogConflict) {
				t.Fatalf("preview bypassed %s conflict: %v", key, err)
			}
			if !reflect.DeepEqual(current, before) {
				t.Fatal("rejected merge mutated persisted data")
			}
		})
	}
}

func TestRound105ConfirmedLocalBaselineCanFinishUnsentSubmission(t *testing.T) {
	for _, field := range []string{"items", "videos", "audios", "files"} {
		for _, applied := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/submitting-applied=%v", field, applied), func(t *testing.T) {
				meta, status := "meta", "pending"
				if field == "items" {
					meta, status = "requestMeta", "creating"
				}
				preparing := map[string]any{"id": "A", field: []any{map[string]any{
					"id": "target", "status": status, "submissionPhase": "preparing", "taskCreatedAt": float64(1000),
					meta:           map[string]any{"submitId": "original-submit", "model": "original-model"},
					"retryContext": map[string]any{"prompt": "保留原输入", "references": []any{}},
				}}}
				current := round105Persist(t, nil, nil, preparing)
				submitting := cloneReviewLog(preparing)
				round105Entry(t, submitting, field, "target")["submissionPhase"] = "submitting"
				if applied {
					// PATCH 确实落库，仅回执丢失；不能用未落库的 503 代替。
					current = round105Persist(t, current, preparing, submitting)
				}
				otherPage := cloneReviewLog(current)
				otherPage["items"] = append(logEntries(otherPage["items"]), round105Result("other-before-check", "items"))
				current = round105Persist(t, current, cloneReviewLog(current), otherPage)
				read := round105Restore(current)
				confirmedBase := cloneReviewLog(preparing)
				if applied {
					confirmedBase = cloneReviewLog(submitting)
				}
				if !reflect.DeepEqual(round105Entry(t, read, field, "target"), round105Entry(t, confirmedBase, field, "target")) {
					t.Fatal("read did not confirm the exact original operation and submitId")
				}
				// 不采纳完整 GET 为基线，否则下一份本地快照会删除未应用到页面的他页条目。
				failed := cloneReviewLog(submitting)
				entry := round105Entry(t, failed, field, "target")
				entry["status"], entry["error"] = "failed", "生成记录保存失败，本次未发送创建请求"
				delete(entry, "submissionPhase")
				if applied {
					if _, err := mergeGenerationLog(current, preparing, failed); !errors.Is(err, ErrGenerationLogConflict) {
						t.Fatalf("old preparing baseline incorrectly authorized finalization: %v", err)
					}
				}
				otherPage = cloneReviewLog(current)
				otherPage["items"] = append(logEntries(otherPage["items"]), round105Result("other-after-check", "items"))
				current = round105Persist(t, current, cloneReviewLog(current), otherPage)
				merged := round105Persist(t, current, confirmedBase, failed)
				if !reflect.DeepEqual(round105Entry(t, merged, field, "target"), entry) || generationLogBusy(round105Restore(merged)) {
					t.Fatalf("unsent submission stayed locked or lost original input: %+v", merged)
				}
				for _, id := range []string{"other-before-check", "other-after-check"} {
					if !reflect.DeepEqual(round105Entry(t, merged, "items", id), round105Entry(t, current, "items", id)) {
						t.Fatalf("lost other page's result %s", id)
					}
				}
				for _, key := range []string{"submitId", "jobId", "taskCreatedAt", "status"} {
					changed := cloneReviewLog(current)
					item := round105Entry(t, changed, field, "target")
					if key == "submitId" {
						item[meta].(map[string]any)[key] = "new-operation"
					} else if key == "taskCreatedAt" {
						item[key] = float64(2000)
					} else if key == "status" {
						item[key] = "success"
					} else {
						item[key] = "new-operation"
					}
					if _, err := mergeGenerationLog(changed, confirmedBase, failed); !errors.Is(err, ErrGenerationLogConflict) {
						t.Fatalf("confirmed old baseline overwrote new %s: %v", key, err)
					}
				}
			})
		}
	}
}

func TestRound105CreateReceiptLostStaysBusy(t *testing.T) {
	for _, field := range []string{"items", "videos", "audios", "files"} {
		t.Run(field, func(t *testing.T) {
			meta, status := "meta", "pending"
			if field == "items" {
				meta, status = "requestMeta", "creating"
			}
			log := map[string]any{"id": "A", field: []any{map[string]any{"id": "target", "status": status, "submissionPhase": "submitting", meta: map[string]any{"submitId": "original-submit"}}}}
			current := round105Persist(t, nil, nil, log)
			restored := round105Restore(current)
			if !generationLogBusy(restored) || !reflect.DeepEqual(round105Entry(t, restored, field, "target"), round105Entry(t, current, field, "target")) {
				t.Fatalf("GET unlocked an unknown creation result: %+v", restored)
			}
		})
	}
}

// FCWX_REVIEW105_PATCHES 由真实页面回归导出；applied=false 表示该次请求未落库。
func TestRound105CapturedLogPatches(t *testing.T) {
	path := os.Getenv("FCWX_REVIEW105_PATCHES")
	if path == "" {
		t.Skip("FCWX_REVIEW105_PATCHES not set")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var captures []struct {
		Name    string         `json:"name"`
		Initial map[string]any `json:"initial"`
		Patches []struct {
			Log     map[string]any `json:"log"`
			Base    map[string]any `json:"base"`
			Applied *bool          `json:"applied"`
		} `json:"patches"`
		WantBusy *bool `json:"wantBusy"`
	}
	if err := json.Unmarshal(raw, &captures); err != nil {
		t.Fatal(err)
	}
	if len(captures) == 0 {
		t.Fatal("capture contains no sequences")
	}
	for _, capture := range captures {
		t.Run(capture.Name, func(t *testing.T) {
			current, applied := cloneReviewLog(capture.Initial), 0
			for i, patch := range capture.Patches {
				if patch.Applied == nil || patch.Log == nil {
					t.Fatalf("patch %d must contain log and explicit applied", i)
				}
				if !*patch.Applied {
					continue
				}
				merged, err := mergeGenerationLog(current, CompactLogTraces(cloneReviewLog(patch.Base)), CompactLogTraces(cloneReviewLog(patch.Log)))
				if err != nil {
					t.Fatalf("applied patch %d conflicts: %v; current=%+v base=%+v log=%+v", i, err, current, patch.Base, patch.Log)
				}
				current = cloneReviewLog(finalizeImageLog(merged, logEntries(merged["items"])))
				applied++
			}
			if applied == 0 {
				t.Fatal("capture contains no applied patches")
			}
			want := strings.Contains(capture.Name, "create-receipt-lost")
			if capture.WantBusy != nil {
				want = *capture.WantBusy
			}
			busy := generationLogBusy(current)
			t.Logf("applied=%d/%d busy=%v wantBusy=%v", applied, len(capture.Patches), busy, want)
			if busy != want || generationLogBusy(round105Restore(current)) != want {
				t.Fatalf("unexpected final/reloaded busy state: %+v", current)
			}
		})
	}
}
