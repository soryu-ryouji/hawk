package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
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
		filtered, ok := server.filterEvent(lockedRequest, library.Event{Name: name, Data: marshal(locked)})
		if !ok || filtered.Name != library.EventItemInvalidated || string(filtered.Data) != `{"id":"locked"}` {
			t.Fatalf("%s did not degrade to safe invalidation: %+v, %v", name, filtered, ok)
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
		Items []library.ItemDTO `json:"items"`
	}
	if err := json.Unmarshal(filtered.Data, &payload); err != nil || len(payload.Items) != 1 || payload.Items[0].ID != "public" {
		t.Fatalf("filtered batch = %+v, %v", payload.Items, err)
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
