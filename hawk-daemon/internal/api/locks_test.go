package api

import (
	"bufio"
	"bytes"
	"encoding/json"
	"image/color"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func TestLockedSidebarAndQueries(t *testing.T) {
	server, lib, token := setupAPI(t)
	handler := server.Handler()
	query := func(t *testing.T, path, body, ticket string, want int, data any) {
		t.Helper()
		method := http.MethodGet
		if body != "" {
			method = http.MethodPost
		}
		req := httptest.NewRequest(method, "/api/v1/"+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Hawk-Unlock", ticket)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		reply := envelope{Data: data}
		if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil || w.Code != want {
			t.Fatalf("%s %s: status=%d want=%d body=%s", path, body, w.Code, want, w.Body)
		}
		if want == http.StatusForbidden && (reply.Error == nil || reply.Error.Code != CodeLocked) {
			t.Fatalf("%s %s: expected LOCKED, got %s", path, body, w.Body)
		}
	}
	add := func(gray uint8, category, tag string, paths ...string) string {
		t.Helper()
		data := makePNG(t, color.Gray{Y: gray})
		hash, err := library.HashReader(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		for _, path := range paths {
			if _, err := lib.ImportFile(bytes.NewReader(data), hash, path, time.Time{}); err != nil {
				t.Fatal(err)
			}
		}
		if _, _, err := lib.ApplyMetadata(hash, func(item *library.Item) {
			item.Categories = []string{category}
			item.Tags = []string{tag}
		}); err != nil {
			t.Fatal(err)
		}
		return hash
	}
	// 同一内容有两个公开位置，主位置在锁内。另三项分别被目录、分类和标签锁覆盖。
	mixed := add(1, "shared", "shared", "album/private/deep/a.png", "album/public/a.png", "a.png")
	private := add(2, "shared", "shared", "album/private/deep/b.png")
	add(3, "locked", "shared", "album/public/c.png")
	add(4, "shared", "locked", "album/public/d.png")
	trash := add(5, "shared", "shared", "removed.png")
	query(t, "item/delete", `{"id":"`+trash+`"}`, "", 200, nil)
	lib.Categories.Register("empty")
	lib.Tags.Register("empty")
	for dim, name := range map[library.LockDim]string{
		library.LockFolder: "album/private", library.LockCategory: "locked", library.LockTag: "locked",
	} {
		if outcome := lib.Locks.Set(dim, name, "pw", nil); outcome != library.ManageOK {
			t.Fatal(outcome)
		}
	}
	outcome, ticket := lib.Locks.Unlock(library.LockFolder, "album/private", "pw")
	if outcome != library.UnlockGranted {
		t.Fatal(outcome)
	}

	for _, tc := range []struct {
		name, ticket                                  string
		root, public, private, shared, locked, unique int
	}{
		{"locked", "", 2, 1, 0, 2, 0, 1},
		{"unlocked", ticket, 6, 3, 2, 5, 1, 4},
		{"invalid_ticket", "invalid", 2, 1, 0, 2, 0, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var root folderNode
			query(t, "folder/list", "", tc.ticket, 200, &root)
			if root.Count != tc.root || len(root.Children) != 1 || root.Children[0].Count != tc.root-1 {
				t.Fatalf("wrong ancestor counts: %+v", root)
			}
			dirs := root.Children[0].Children
			if len(dirs) != 2 || dirs[0].Path != "album/private" || dirs[0].Count != tc.private || dirs[1].Count != tc.public {
				t.Fatalf("wrong folder counts: %+v", dirs)
			}
			if tc.private == 0 {
				if dirs[0].Children == nil || len(dirs[0].Children) != 0 || dirs[0].ModificationTime != 0 {
					t.Fatalf("locked folder exposed details: %+v", dirs[0])
				}
			} else if len(dirs[0].Children) != 1 || dirs[0].Children[0].Count != tc.private {
				t.Fatalf("missing unlocked subtree: %+v", dirs[0])
			}
			want := []library.TaxonInfo{{Name: "empty"}, {Name: "locked", Count: tc.locked}, {Name: "shared", Count: tc.shared}}
			for _, endpoint := range []string{"category/list", "tag/list"} {
				var got []library.TaxonInfo
				query(t, endpoint, "", tc.ticket, 200, &got)
				if !slices.Equal(got, want) {
					t.Fatalf("%s = %+v, want %+v", endpoint, got, want)
				}
			}
			var unique int
			query(t, "item/count", "", tc.ticket, 200, &unique)
			if unique != tc.unique {
				t.Fatalf("item/count = %d, want %d", unique, tc.unique)
			}
			var skeleton struct {
				Counts library.FilterCounts `json:"filter_counts"`
			}
			query(t, "item/skeleton", `{"include_filter_counts":true}`, tc.ticket, 200, &skeleton)
			counts := skeleton.Counts
			if counts.Stars != [6]int{tc.root} || len(counts.Extensions) != 1 || counts.Extensions["png"] != tc.root {
				t.Fatalf("筛选数量应与当前票据可见的位置一致，得到 %+v，期望 %d", counts, tc.root)
			}
		})
	}

	for _, endpoint := range []string{"item/list", "item/skeleton"} {
		var result map[string]any
		query(t, endpoint, `{}`, "", 200, &result)
		if _, ok := result["filter_counts"]; ok {
			t.Fatalf("%s 默认不应返回筛选数量", endpoint)
		}
		if endpoint == "item/list" {
			query(t, endpoint, `{"include_filter_counts":true}`, "", 200, &result)
			if _, ok := result["filter_counts"]; ok {
				t.Fatal("item/list 不应返回筛选数量")
			}
		}
		for _, body := range []string{`{"folders":["album/private/deep"]}`, `{"categories":["locked"]}`, `{"tags":["locked"]}`} {
			query(t, endpoint, body, "", 403, nil)
			query(t, endpoint, body, ticket, 200, nil)
		}
		query(t, endpoint, `{"order_by":"invalid"}`, "", 400, nil)
	}
	query(t, "item/aggregate", `{"ids":["`+mixed+`"]}`, "", 200, nil)
	selection := `{"ids":["` + mixed + `","` + private + `"]}`
	query(t, "item/aggregate", selection, "", 403, nil)
	query(t, "item/aggregate", selection, ticket, 200, nil)
}

func TestLockSnapshotsAndEvents(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	get := func(path, ticket string) map[string]any {
		t.Helper()
		status, reply, _ := getWithUnlock(t, httpServer.URL, "/api/v1/"+path, token, ticket)
		if status != http.StatusOK {
			t.Fatalf("%s: %d %v", path, status, reply)
		}
		return reply["data"].(map[string]any)
	}
	if data := get("lock/list", ""); data["unlocked"] != false {
		t.Fatalf("empty lock set must not validate a ticket: %v", data)
	}

	const nested = "album/private/deep"
	for _, path := range []string{"album", nested, "album2"} {
		if outcome := lib.Locks.Set(library.LockFolder, path, "pw", nil); outcome != library.ManageOK {
			t.Fatal(outcome)
		}
		lib.Filter.SetFolder(path, true)
		lib.Prefs.Set("folder:"+path, library.ViewSort{OrderBy: "size", Order: "asc"})
	}
	lib.Prefs.Set("tag:"+nested, library.ViewSort{OrderBy: "name", Order: "asc"})
	outcome, ticket := lib.Locks.Unlock(library.LockFolder, "album", "pw")
	if outcome != library.UnlockGranted {
		t.Fatal(outcome)
	}
	checkFolders := func(snapshot map[string]any, unlocked bool) {
		t.Helper()
		want := []any{"album", "album2"}
		if unlocked {
			want = []any{"album", nested, "album2"}
		}
		if !slices.Equal(snapshot["folders"].([]any), want) {
			t.Fatalf("folders = %v, want %v", snapshot, want)
		}
	}
	checkHTTP := func(header string, unlocked bool) {
		t.Helper()
		locks := get("lock/list", header)
		if locks["unlocked"] != unlocked {
			t.Fatalf("lock/list = %v, want unlocked=%v", locks, unlocked)
		}
		checkFolders(locks, unlocked)
		checkFolders(get("global_filter/list", header), unlocked)
		prefs := get("view/preferences", header)
		_, visible := prefs["folder:"+nested]
		if visible != unlocked || prefs["folder:album"] == nil || prefs["folder:album2"] == nil || prefs["tag:"+nested] == nil {
			t.Fatalf("view/preferences = %v, want unlocked=%v", prefs, unlocked)
		}
	}
	checkHTTP("", false)
	checkHTTP("invalid, "+ticket, true)

	// 同时连接两位订阅者。隐藏集按连接过滤，锁集变化对两条连接都只广播公开入口。
	subscribe := func(ticket string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, httpServer.URL+"/api/v1/events?unlock="+ticket, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		client := http.Client{Timeout: 5 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	locked := subscribe("")
	defer locked.Body.Close()
	unlocked := subscribe(ticket)
	defer unlocked.Body.Close()
	lockedStream := bufio.NewScanner(locked.Body)
	unlockedStream := bufio.NewScanner(unlocked.Body)
	checkEvent := func(stream *bufio.Scanner, name string, visible bool) {
		t.Helper()
		for stream.Scan() {
			if stream.Text() != "event: "+name {
				continue
			}
			if !stream.Scan() {
				break
			}
			var snapshot map[string]any
			if err := json.Unmarshal([]byte(strings.TrimPrefix(stream.Text(), "data: ")), &snapshot); err != nil ||
				len(snapshot) != 3 || snapshot["categories"] == nil || snapshot["tags"] == nil {
				t.Fatalf("invalid %s payload: %s", name, stream.Text())
			}
			checkFolders(snapshot, visible)
			return
		}
		t.Fatalf("missing %s: %v", name, stream.Err())
	}
	lib.Bus.Publish(library.GlobalFilterChangedEvent, lib.Filter.Snapshot())
	checkEvent(lockedStream, library.GlobalFilterChangedEvent, false)
	checkEvent(unlockedStream, library.GlobalFilterChangedEvent, true)
	status, result := request(t, httpServer.URL, http.MethodPost, "/api/v1/lock/set", token, map[string]string{
		"dimension": "category", "name": "extra", "password": "pw",
	})
	if status != http.StatusOK {
		t.Fatalf("lock/set: %d %v", status, result)
	}
	checkEvent(lockedStream, library.LocksChangedEvent, false)
	checkEvent(unlockedStream, library.LocksChangedEvent, false)
	checkHTTP(ticket, false)
	lib.Bus.Publish(library.GlobalFilterChangedEvent, lib.Filter.Snapshot())
	checkEvent(unlockedStream, library.GlobalFilterChangedEvent, false)
}

func TestDeleteRestoreOnlyWritableLocations(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	picture := makePNG(t, color.White)
	id, err := library.HashReader(bytes.NewReader(picture))
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"private/a.png", "vault/b.png", "public/c.png", "d.png"} {
		if _, err := lib.ImportFile(bytes.NewReader(picture), id, path, time.Time{}); err != nil {
			t.Fatal(err)
		}
	}
	check := func(action, path string, want int) {
		t.Helper()
		body := map[string]string{"id": id}
		if path != "" {
			body["path"] = path
		}
		status, reply := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/"+action, token, body)
		if status != want || (status == 403 && reply["error"].(map[string]any)["code"] != CodeLocked) {
			t.Fatalf("%s %v: %d %v", action, body, status, reply)
		}
	}
	if outcome := lib.Locks.Set(library.LockFolder, "private", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	check("delete", "private/a.png", 403)
	check("delete", "", 200)
	check("delete", "", 403)
	check("update", "", 403)
	if outcome := lib.Locks.Set(library.LockFolder, library.TrashPrefix+"vault", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	check("restore", "vault/b.png", 403)
	check("restore", library.TrashPrefix+"vault/b.png", 403)
	check("restore", "", 200)
	check("restore", "", 403)
	for _, path := range []string{"private/a.png", library.TrashPrefix + "vault/b.png", "public/c.png", "d.png"} {
		if hash, ok := lib.Index.HashByLocation(path); !ok || hash != id {
			t.Fatalf("missing %s after delete/restore: %v", path, lib.Index.ItemLocations(id, nil))
		}
	}
}
