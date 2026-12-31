package api

import (
	"encoding/json"
	"image/color"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func TestFilterEventUsesConnectionUnlockTicket(t *testing.T) {
	server, lib, _ := setupAPI(t)
	if outcome := lib.Locks.Set(library.LockFolder, "private", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	if outcome := lib.Locks.Set(library.LockCategory, "secret", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	locked := library.ItemDTO{ID: "locked", Path: "private/a.png", Paths: []string{"private/a.png"}}
	categoryLocked := library.ItemDTO{ID: "category", Path: "public/b.png", Paths: []string{"public/b.png"}, Categories: []string{"secret"}}
	public := library.ItemDTO{ID: "public", Path: "public/c.png", Paths: []string{"public/c.png"}}
	marshal := func(value any) []byte {
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	lockedRequest := httptest.NewRequest(http.MethodGet, "/api/v1/events", nil)
	if _, ok := server.filterEvent(lockedRequest, library.Event{Name: library.EventItemAdded, Data: marshal(locked)}); ok {
		t.Fatal("item.added leaked locked DTO")
	}
	for _, name := range []string{library.EventItemUpdated, library.EventItemRestored} {
		filtered, ok := server.filterEvent(lockedRequest, library.Event{Sequence: 17, Name: name, Data: marshal(locked)})
		if !ok || filtered.Name != library.EventItemInvalidated || filtered.Sequence != 17 || string(filtered.Data) != `{"id":"locked"}` {
			t.Fatalf("%s did not degrade to safe invalidation with sequence: %+v, %v", name, filtered, ok)
		}
	}
	filtered, ok := server.filterEvent(lockedRequest, library.Event{Name: library.EventItemUpdated, Data: marshal(categoryLocked)})
	if !ok || filtered.Name != library.EventItemInvalidated || string(filtered.Data) != `{"id":"category"}` {
		t.Fatalf("category-locked DTO did not degrade to safe invalidation: %+v, %v", filtered, ok)
	}
	if _, ok := server.filterEvent(lockedRequest, library.Event{Name: library.EventItemAdded, Data: marshal(public)}); !ok {
		t.Fatal("public DTO was filtered")
	}

	batch := library.Event{Name: library.EventItemsUpdated, Data: marshal(map[string]any{"items": []library.ItemDTO{public, locked}})}
	filtered, ok = server.filterEvent(lockedRequest, batch)
	if !ok {
		t.Fatal("batch with public item was dropped")
	}
	var payload struct {
		Items          []library.ItemDTO `json:"items"`
		InvalidatedIDs []string          `json:"invalidated_ids"`
	}
	if err := json.Unmarshal(filtered.Data, &payload); err != nil || len(payload.Items) != 1 || payload.Items[0].ID != "public" {
		t.Fatalf("filtered batch = %+v, %v", payload.Items, err)
	}
	if len(payload.InvalidatedIDs) != 1 || payload.InvalidatedIDs[0] != "locked" {
		t.Fatalf("missing invalidations: %s", filtered.Data)
	}
	hiddenBatch := library.Event{Name: library.EventItemsUpdated, Data: marshal(map[string]any{"items": []library.ItemDTO{categoryLocked}})}
	filtered, ok = server.filterEvent(lockedRequest, hiddenBatch)
	if !ok || string(filtered.Data) != `{"items":[],"invalidated_ids":["category"]}` {
		t.Fatalf("fully hidden batch must invalidate old rows without metadata: %s", filtered.Data)
	}

	outcome, ticket := lib.Locks.Unlock(library.LockFolder, "private", "pw")
	if outcome != library.UnlockGranted {
		t.Fatal(outcome)
	}
	unlockedRequest := httptest.NewRequest(http.MethodGet, "/api/v1/events?unlock="+ticket, nil)
	if _, ok := server.filterEvent(unlockedRequest, library.Event{Name: library.EventItemAdded, Data: marshal(locked)}); !ok {
		t.Fatal("global unlock ticket did not unlock folder event")
	}
	if _, ok := server.filterEvent(unlockedRequest, library.Event{Name: library.EventItemAdded, Data: marshal(categoryLocked)}); !ok {
		t.Fatal("global unlock ticket did not unlock category event")
	}
	if updated, ok := server.filterEvent(unlockedRequest, library.Event{Name: library.EventItemUpdated, Data: marshal(locked)}); !ok || updated.Name != library.EventItemUpdated {
		t.Fatal("unlocked client did not receive the complete update")
	}
}

func TestFilterTaskProgressActiveResources(t *testing.T) {
	server, lib, _ := setupAPI(t)
	if outcome := lib.Locks.Set(library.LockFolder, "private", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	ids := make(map[string]string)
	for _, rel := range []string{"public.png", "private/secret.png"} {
		abs := filepath.Join(lib.Paths.Root, rel)
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatal(err)
		}
		c := color.RGBA{R: 255, A: 255}
		if rel != "public.png" {
			c = color.RGBA{G: 255, A: 255}
		}
		if err := os.WriteFile(abs, makePNG(t, c), 0o644); err != nil {
			t.Fatal(err)
		}
		result, err := lib.UpsertFile(abs, "", false)
		if err != nil {
			t.Fatal(err)
		}
		ids[rel] = result.Hash
	}
	event := library.Event{Name: library.EventTaskProgress}
	event.Data, _ = json.Marshal(library.TaskProgress{
		Task:   "thumbnail",
		Active: 2,
		ActiveResources: []library.TaskActiveResource{
			// 模拟事件排队前的旧锁内路径；过滤必须按当前 DTO 重建，不能透传。
			{ID: ids["public.png"], Name: "old.png", Path: "private/old.png"},
			{ID: ids["private/secret.png"], Name: "secret.png", Path: "private/secret.png"},
		},
	})

	lockedRequest := httptest.NewRequest(http.MethodGet, "/api/v1/events", nil)
	filtered, ok := server.filterEvent(lockedRequest, event)
	if !ok {
		t.Fatal("task progress frame was dropped")
	}
	var payload library.TaskProgress
	if err := json.Unmarshal(filtered.Data, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Active != 2 || len(payload.ActiveResources) != 1 || payload.ActiveResources[0].Path != "public.png" || payload.ActiveResources[0].Name != "public.png" {
		t.Fatalf("filtered active resources = %+v", payload)
	}

	outcome, ticket := lib.Locks.Unlock(library.LockFolder, "private", "pw")
	if outcome != library.UnlockGranted {
		t.Fatal(outcome)
	}
	unlockedRequest := httptest.NewRequest(http.MethodGet, "/api/v1/events?unlock="+ticket, nil)
	filtered, ok = server.filterEvent(unlockedRequest, event)
	if !ok {
		t.Fatal("unlocked task progress frame was dropped")
	}
	if err := json.Unmarshal(filtered.Data, &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.ActiveResources) != 2 {
		t.Fatalf("unlocked active resources = %+v", payload.ActiveResources)
	}
}

func TestWriteSSEEventIncludesMonotonicSequence(t *testing.T) {
	recorder := httptest.NewRecorder()
	writeSSEEvent(recorder, library.Event{Sequence: 42, Name: library.EventLocksChanged, Data: []byte("{\"folders\":[]}")})
	want := "id: 42\nevent: locks.changed\ndata: {\"folders\":[]}\n\n"
	if recorder.Body.String() != want {
		t.Fatalf("SSE 帧 = %q，期望 %q", recorder.Body.String(), want)
	}
}

func TestStatusIncludesSSEBackpressureMetrics(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	status, envelope := request(t, httpServer.URL, "GET", "/api/v1/app/status", token, nil)
	if status != http.StatusOK {
		t.Fatalf("status = %d, body=%v", status, envelope)
	}
	data, ok := envelope["data"].(map[string]any)
	if !ok {
		t.Fatalf("status data = %v", envelope["data"])
	}
	metrics := lib.Bus.Metrics()
	expected := map[string]float64{
		"sse_subscribers":    float64(metrics.Subscribers),
		"sse_queue_capacity": float64(metrics.QueueCapacity),
		"sse_queue_depth":    float64(metrics.QueueDepth),
		"sse_coalesced":      float64(metrics.Coalesced),
		"sse_dropped":        float64(metrics.Dropped),
		"sse_recoveries":     float64(metrics.Recoveries),
		"sse_lagged":         float64(metrics.Lagged),
	}
	for name, want := range expected {
		if got, ok := data[name].(float64); !ok || got != want {
			t.Errorf("%s = %v，期望 %v", name, data[name], want)
		}
	}
}
