package api

import (
	"bytes"
	"image/color"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func TestLocalImportAndReplaceHTTP(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	src := filepath.Join(t.TempDir(), "source.png")
	original := makePNG(t, color.White)
	if err := os.WriteFile(src, original, 0o644); err != nil {
		t.Fatal(err)
	}
	mtime := time.Unix(1700000000, 0)
	if err := os.Chtimes(src, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	status, reply := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, map[string]any{
		"path": src, "name": "target", "folder_path": "目录", "tags": []string{"keep"}, "website": "https://example.org",
	})
	if status != http.StatusOK {
		t.Fatalf("path import=%d %v", status, reply)
	}
	item := reply["data"].(map[string]any)["item"].(map[string]any)
	id := item["id"].(string)
	path := "目录/target.png"
	if item["path"] != path || item["modification_time"] != float64(mtime.UnixMilli()) {
		t.Fatalf("imported item=%v", item)
	}

	// 给同一内容增加第二个位置，再只替换指定位置。
	status, reply = sendFile(t, httpServer.URL, "upload", token, "other.png", original, nil)
	if status != http.StatusOK || reply["data"].(map[string]any)["already_existed"] != true {
		t.Fatalf("duplicate=%d %v", status, reply)
	}
	form := url.Values{"id": {id}, "path": {path}}
	status, reply = sendFile(t, httpServer.URL, "replace", token, "image.png", []byte("invalid"), form)
	if status != http.StatusBadRequest || reply["error"].(map[string]any)["code"] != CodeUnsupportedFormat {
		t.Fatalf("bad image=%d %v", status, reply)
	}
	checkFile := func(name string, want []byte) {
		t.Helper()
		got, err := os.ReadFile(filepath.Join(lib.Paths.Root, name))
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("unexpected file content: %s %v", name, err)
		}
	}
	checkFile(path, original)
	edited := makePNG(t, color.Black)
	status, reply = sendFile(t, httpServer.URL, "replace", token, "blob", edited, form)
	if status != http.StatusOK {
		t.Fatalf("replace=%d %v", status, reply)
	}
	updated := reply["data"].(map[string]any)
	actualHash, err := library.HashFile(filepath.Join(lib.Paths.Root, path))
	if err != nil || updated["id"] != actualHash || updated["id"] == id || updated["path"] != path || updated["modification_time"] != float64(mtime.UnixMilli()) || updated["url"] != "https://example.org" || updated["tags"].([]any)[0] != "keep" {
		t.Fatalf("replacement=%v err=%v", updated, err)
	}
	checkFile(path, edited)
	checkFile("other.png", original)
	status, reply = sendFile(t, httpServer.URL, "replace", token, "blob", original, form)
	if status != http.StatusBadRequest {
		t.Fatalf("stale id must not replace=%d %v", status, reply)
	}
	checkFile(path, edited)
}

func TestInvalidImportHTTP(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	for _, endpoint := range []string{"add", "upload", "replace"} {
		status, reply := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/"+endpoint, token, map[string]any{"img_base64": "invalid"})
		if status != http.StatusBadRequest {
			t.Fatalf("%s accepted obsolete field: %d %v", endpoint, status, reply)
		}
	}
	for _, test := range []struct {
		filename string
		data     []byte
		fields   url.Values
	}{
		{"blob", []byte("not an image"), nil},
		{"empty.png", nil, nil},
		{"a.png", []byte("a"), url.Values{"name": {"a", "b"}}},
		{"a.png", []byte("a"), url.Values{"path": {"private.png"}}},
		{"a.png", []byte("a"), url.Values{"folder_path": {"../escape"}}},
		{"a.png", []byte("a"), url.Values{"folder_path": {".hawk/trash/secret"}}},
	} {
		status, reply := sendFile(t, httpServer.URL, "upload", token, test.filename, test.data, test.fields)
		if status != http.StatusBadRequest {
			t.Fatalf("invalid form %v: %d %v", test.fields, status, reply)
		}
	}
	if lib.Index.Count() != 0 {
		t.Fatal("invalid multipart created an item")
	}
}

func TestUploadCacheCleanup(t *testing.T) {
	server, lib, token := setupAPI(t)
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", "blob")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(makePNG(t, color.Black)); err != nil {
		t.Fatal(err)
	}
	if err = writer.WriteField("website", "https://example.org"); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		length int64
		trim   int
		status int
	}{
		{"unknown size", -1, 0, http.StatusOK},
		{"interrupted after file", -1, 10, http.StatusBadRequest},
		{"too large", maxRequestBytes + 1, 0, http.StatusRequestEntityTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/api/v1/item/upload", io.LimitReader(bytes.NewReader(body.Bytes()), int64(body.Len()-tc.trim)))
			req.ContentLength = tc.length
			req.Header.Set("Content-Type", writer.FormDataContentType())
			req.Header.Set("Authorization", "Bearer "+token)
			w := httptest.NewRecorder()
			server.Handler().ServeHTTP(w, req)
			if w.Code != tc.status {
				t.Fatalf("status=%d body=%s", w.Code, w.Body)
			}
			files, err := filepath.Glob(filepath.Join(lib.Paths.CacheDir, "upload-*"))
			if err != nil || len(files) > 0 {
				t.Fatalf("staging files=%v err=%v", files, err)
			}
		})
	}
}

func TestUploadNewItemIntoLockedFolder(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	if outcome := lib.Locks.Set(library.LockFolder, "private", "pw", nil); outcome != library.ManageOK {
		t.Fatalf("set lock = %v", outcome)
	}
	fields := url.Values{"folder_path": {"private"}}
	picture := makePNG(t, color.Black)
	status, reply := sendFile(t, httpServer.URL, "upload", token, "blob", picture, fields)
	if status != http.StatusOK {
		t.Fatalf("locked folder rejected new upload = %d %v", status, reply)
	}
	status, reply = sendFile(t, httpServer.URL, "upload", token, "blob", picture, fields)
	if status != http.StatusForbidden || reply["error"].(map[string]any)["code"] != CodeLocked {
		t.Fatalf("duplicate locked item must not leak metadata = %d %v", status, reply)
	}
	status, reply = sendFile(t, httpServer.URL, "upload", token, "blob", makePNG(t, color.White), url.Values{
		"folder_path": {"private"}, "name": {"custom"},
	})
	if status != http.StatusForbidden || reply["error"].(map[string]any)["code"] != CodeLocked {
		t.Fatalf("custom name can probe locked paths = %d %v", status, reply)
	}
}

func TestUploadTrashOnlyDuplicateIntoLockedFolder(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	picture := makePNG(t, color.Black)
	status, reply := sendFile(t, httpServer.URL, "upload", token, "blob", picture, url.Values{"tags": {"secret"}})
	if status != http.StatusOK {
		t.Fatalf("seed upload = %d %v", status, reply)
	}
	id := reply["data"].(map[string]any)["item"].(map[string]any)["id"].(string)
	status, reply = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/delete", token, map[string]any{"id": id})
	if status != http.StatusOK || lib.Index.HasLibraryLocation(id) || !lib.Index.Contains(id) {
		t.Fatalf("seed item must be trash-only = %d %v", status, reply)
	}
	if outcome := lib.Locks.Set(library.LockTag, "secret", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	if outcome := lib.Locks.Set(library.LockFolder, "private", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	status, reply = sendFile(t, httpServer.URL, "upload", token, "blob", picture, url.Values{"folder_path": {"private"}})
	if status != http.StatusForbidden || reply["error"].(map[string]any)["code"] != CodeLocked {
		t.Fatalf("trash-only locked metadata leaked = %d %v", status, reply)
	}
}

func TestConcurrentDuplicateUploadIntoLockedFolder(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	if outcome := lib.Locks.Set(library.LockFolder, "private", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	if err := writer.WriteField("folder_path", "private"); err != nil {
		t.Fatal(err)
	}
	part, err := writer.CreateFormFile("file", "blob")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(makePNG(t, color.Black)); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	type outcome struct {
		status int
		err    error
	}
	start := make(chan struct{})
	results := make(chan outcome, 2)
	for range 2 {
		go func() {
			<-start
			req, err := http.NewRequest(http.MethodPost, httpServer.URL+"/api/v1/item/upload", bytes.NewReader(body.Bytes()))
			if err != nil {
				results <- outcome{err: err}
				return
			}
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("Content-Type", writer.FormDataContentType())
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				results <- outcome{err: err}
				return
			}
			defer resp.Body.Close()
			results <- outcome{status: resp.StatusCode}
		}()
	}
	close(start)
	counts := map[int]int{}
	for range 2 {
		result := <-results
		if result.err != nil {
			t.Fatal(result.err)
		}
		counts[result.status]++
	}
	if counts[http.StatusOK] != 1 || counts[http.StatusForbidden] != 1 {
		t.Fatalf("concurrent duplicate statuses = %v", counts)
	}
}
