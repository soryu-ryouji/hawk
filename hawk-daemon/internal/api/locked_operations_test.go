package api

import (
	"bytes"
	"encoding/json"
	"image/color"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func setupLockedOperations(t *testing.T) (*library.Library, func(path, body, ticket string, want int)) {
	t.Helper()
	server, lib, token := setupAPI(t)
	handler := server.Handler()
	return lib, func(path, body, ticket string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/"+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Hawk-Unlock", ticket)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		var reply envelope
		if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil || w.Code != want {
			t.Fatalf("%s %s: status=%d want=%d body=%s", path, body, w.Code, want, w.Body)
		}
		if want == http.StatusForbidden && (reply.Error == nil || reply.Error.Code != CodeLocked) {
			t.Fatalf("%s %s: expected LOCKED, got %s", path, body, w.Body)
		}
	}
}

func unlockForWrite(t *testing.T, lib *library.Library, dim library.LockDim, name string) string {
	t.Helper()
	outcome, ticket := lib.Locks.Unlock(dim, name, "pw")
	if outcome != library.UnlockGranted {
		t.Fatal(outcome)
	}
	return ticket
}

func TestLockedFolderOperations(t *testing.T) {
	lib, post := setupLockedOperations(t)
	for _, dir := range []string{"album/private/deep", "album2", library.TrashPrefix + "album/private/restore"} {
		if err := os.MkdirAll(filepath.Join(lib.Paths.Root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if outcome := lib.Locks.Set(library.LockFolder, "album/private", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	post("folder/create", `{"name":"new","parent_path":" album/private/deep "}`, "", 403)
	post("folder/update", `{"path":"album2","parent_path":"album/private"}`, "", 403)
	post("folder/restore", `{"path":"album/private/restore"}`, "", 403)
	if runtime.GOOS == "windows" {
		post("folder/delete", `{"path":"ALBUM"}`, "", 403)
		post("folder/create", `{"name":"new","parent_path":"Album/Private."}`, "", 403)
	}
	for _, path := range []string{"album", "album/private", "album/private/deep"} {
		post("folder/update", `{"path":"`+path+`","name":"renamed"}`, "", 403)
		post("folder/delete", `{"path":"`+path+`"}`, "", 403)
	}
	// 同名前缀的兄弟目录不受影响。解锁后允许在受保护的目录创建子目录。
	post("folder/update", `{"path":"album2","name":"public"}`, "", 200)
	ticket := unlockForWrite(t, lib, library.LockFolder, "album/private")
	post("folder/create", `{"name":"new","parent_path":"album/private/deep"}`, ticket, 200)
	post("folder/restore", `{"path":"album/private/restore"}`, ticket, 200)
}

func TestLockedFolderInTrash(t *testing.T) {
	lib, post := setupLockedOperations(t)
	if err := os.MkdirAll(filepath.Join(lib.Paths.Root, "album", "private"), 0o755); err != nil {
		t.Fatal(err)
	}
	if outcome := lib.Locks.Set(library.LockFolder, "album/private", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	ticket := unlockForWrite(t, lib, library.LockFolder, "album/private")
	post("folder/delete", `{"path":"album"}`, ticket, 200)
	// 即使被锁的是空目录，旧票据也不能用于清空或恢复整棵子树。
	post("folder/restore", `{"path":"album"}`, "", 403)
	post("trash/clear", "", ticket, 403)
	if _, err := os.Stat(filepath.Join(lib.Paths.TrashDir, "album", "private")); err != nil {
		t.Fatal(err)
	}
	ticket = unlockForWrite(t, lib, library.LockFolder, library.TrashPrefix+"album/private")
	post("folder/restore", `{"path":"album"}`, ticket, 200)
	if !lib.Locks.Contains(library.LockFolder, "album/private") {
		t.Fatal("恢复后目录锁没有跟随原路径")
	}
}

func TestLockedTaxonomyOperations(t *testing.T) {
	for _, dim := range []library.LockDim{library.LockCategory, library.LockTag} {
		t.Run(string(dim), func(t *testing.T) {
			lib, post := setupLockedOperations(t)
			prefix := string(dim) + "/"
			post(prefix+"create", `{"name":"private"}`, "", 200)
			post(prefix+"create", `{"name":"public"}`, "", 200)
			if outcome := lib.Locks.Set(dim, "private", "pw", nil); outcome != library.ManageOK {
				t.Fatal(outcome)
			}
			post(prefix+"update", `{"name":" private ","new_name":"public"}`, "", 403)
			post(prefix+"update", `{"name":"public","new_name":" private "}`, "", 403)
			post(prefix+"delete", `{"name":" private "}`, "", 403)
			post(prefix+"update", `{"name":" private ","new_name":"renamed"}`, unlockForWrite(t, lib, dim, "private"), 200)
			post(prefix+"delete", `{"name":" renamed "}`, unlockForWrite(t, lib, dim, "renamed"), 200)
			if lib.Locks.Contains(dim, "renamed") {
				t.Fatal("解锁后删除应清除对应锁")
			}
		})
	}
}

func TestClearTrashRejectsEntireBatchWithHiddenItem(t *testing.T) {
	lib, post := setupLockedOperations(t)
	items := map[string]string{}
	for i, name := range []string{"public.png", "private.png"} {
		data := makePNG(t, color.Gray{Y: uint8(i)})
		hash, err := library.HashReader(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := lib.ImportFile(bytes.NewReader(data), hash, name, time.Time{}); err != nil {
			t.Fatal(err)
		}
		if name == "private.png" {
			if _, _, err := lib.ApplyMetadata(hash, func(item *library.Item) { item.Tags = []string{"private"} }); err != nil {
				t.Fatal(err)
			}
		}
		post("item/delete", `{"id":"`+hash+`"}`, "", 200)
		items[name] = hash
	}
	if outcome := lib.Locks.Set(library.LockTag, "private", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	post("trash/clear", "", "invalid", 403)
	for name, hash := range items {
		if _, err := os.Stat(filepath.Join(lib.Paths.TrashDir, name)); err != nil || !lib.Index.Contains(hash) {
			t.Fatalf("拒绝清空后 %s 的文件或索引丢失: %v", name, err)
		}
	}
	post("trash/clear", "", unlockForWrite(t, lib, library.LockTag, "private"), 200)
	for name, hash := range items {
		if _, err := os.Stat(filepath.Join(lib.Paths.TrashDir, name)); !os.IsNotExist(err) || lib.Index.Contains(hash) {
			t.Fatalf("解锁清空后 %s 的文件或索引仍存在: %v", name, err)
		}
	}
}
