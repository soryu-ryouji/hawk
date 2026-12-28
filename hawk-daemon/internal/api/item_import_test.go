package api

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/gif"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func testMP4(t *testing.T) []byte {
	t.Helper()
	// 16×16 纯黑单帧静音视频，文件头在前，最后一个 box 是 mdat。
	video, err := os.ReadFile("testdata/frame.mp4")
	if err != nil {
		t.Fatal(err)
	}
	return video
}

func TestAnonymousVideoFormat(t *testing.T) {
	video := testMP4(t)
	mdat := bytes.Index(video, []byte("mdat")) - 4
	empty := bytes.Clone(video[:mdat+8])
	binary.BigEndian.PutUint32(empty[mdat:], 8)
	extended := bytes.Clone(video[:mdat])
	extended = append(extended, 0, 0, 0, 1, 'm', 'd', 'a', 't')
	extended = binary.BigEndian.AppendUint64(extended, uint64(len(video)-mdat+8))
	extended = append(extended, video[mdat+8:]...)
	oversized := bytes.Clone(video)
	binary.BigEndian.PutUint32(oversized[bytes.Index(video, []byte("trak"))-4:], uint32(len(video)))
	for _, tc := range []struct {
		name string
		data []byte
		want string
	}{
		{"video", video, "mp4"},
		{"extended size", extended, "mp4"},
		{"header only", video[:binary.BigEndian.Uint32(video)], ""},
		{"audio track", bytes.Replace(video, []byte("vide"), []byte("soun"), 1), ""},
		{"other container", bytes.Replace(video, []byte("isom"), []byte("qt  "), 1), ""},
		{"missing sample table", bytes.Replace(video, []byte("stbl"), []byte("free"), 1), ""},
		{"empty media", empty, ""},
		{"truncated media", video[:len(video)-1], ""},
		{"truncated extended box", extended[:mdat+10], ""},
		{"oversized child", oversized, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := library.UploadExtension(bytes.NewReader(tc.data)); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestAnonymousMediaUpload(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	var animation bytes.Buffer
	frame := image.NewPaletted(image.Rect(0, 0, 2, 2), color.Palette{color.Black, color.White})
	if err := gif.EncodeAll(&animation, &gif.GIF{Image: []*image.Paletted{frame, frame}, Delay: []int{5, 8}}); err != nil {
		t.Fatal(err)
	}
	const website = "https://example.org/post"
	for _, tc := range []struct {
		ext, kind string
		data      []byte
	}{
		{"mp4", "video", testMP4(t)},
		{"gif", "image", animation.Bytes()},
	} {
		fields := url.Values{"folder_path": {"收藏"}, "website": {website}}
		status, reply := sendFile(t, httpServer.URL, "upload", token, "blob", tc.data, fields)
		if status != http.StatusOK {
			t.Fatalf("%s upload=%d %v", tc.ext, status, reply)
		}
		item := reply["data"].(map[string]any)["item"].(map[string]any)
		id := item["id"].(string)
		path := "收藏/" + id + "." + tc.ext
		if item["path"] != path || item["resource_kind"] != tc.kind || item["url"] != website {
			t.Fatalf("unexpected media item: %v", item)
		}
		saved, err := os.ReadFile(filepath.Join(lib.Paths.Root, path))
		if err != nil || !bytes.Equal(saved, tc.data) {
			t.Fatalf("%s upload bytes changed: %v", tc.ext, err)
		}
		if tc.ext == "mp4" {
			status, reply = sendFile(t, httpServer.URL, "replace", token, "blob", tc.data, url.Values{"id": {id}, "path": {path}})
			if status != http.StatusBadRequest || reply["error"].(map[string]any)["code"] != CodeUnsupportedFormat {
				t.Fatalf("image replace accepted MP4: %d %v", status, reply)
			}
		}
	}
}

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

func TestReplaceReturnsRequestedLocation(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	add := func(path string, data []byte, mtime time.Time) string {
		t.Helper()
		hash, err := library.HashReader(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := lib.ImportFile(bytes.NewReader(data), hash, path, mtime); err != nil {
			t.Fatal(err)
		}
		return hash
	}
	original, edited := makePNG(t, color.White), makePNG(t, color.Black)
	targetTime := time.Unix(1700000000, 0)
	const target = "public/target.png"
	// 两种内容的主位置都在锁内，但各自也有可见位置。
	add("locked/original.png", original, time.Time{})
	id := add(target, original, targetTime)
	add("locked/edited.png", edited, time.Time{})
	editedID := add("other/result.png", edited, time.Time{})
	if outcome := lib.Locks.Set(library.LockFolder, "locked", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	status, reply := sendFile(t, httpServer.URL, "replace", token, "blob", original, url.Values{"id": {id}, "path": {"locked/original.png"}})
	if status != http.StatusForbidden || reply["error"].(map[string]any)["code"] != CodeLocked {
		t.Fatalf("replace locked location = %d %v", status, reply)
	}
	status, reply = request(t, httpServer.URL, http.MethodGet, "/api/v1/item/detail?id="+id+"&path="+url.QueryEscape(target), token, nil)
	if status != http.StatusOK {
		t.Fatalf("detail = %d %v", status, reply)
	}
	detail := reply["data"].(map[string]any)
	status, reply = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/list", token, map[string]any{"ids": []string{id}})
	if status != http.StatusOK {
		t.Fatalf("list = %d %v", status, reply)
	}
	list := reply["data"].(map[string]any)["items"].([]any)
	if len(list) != 1 {
		t.Fatalf("unexpected visible rows: %v", list)
	}
	for _, dto := range []map[string]any{detail, list[0].(map[string]any)} {
		if !slices.Equal(dto["paths"].([]any), []any{target}) || !slices.Equal(dto["folders"].([]any), []any{"public"}) {
			t.Fatalf("unexpected visible locations: %v", dto)
		}
	}

	for _, tc := range []struct {
		name, wantID string
		data         []byte
		paths, dirs  []any
	}{
		{"unchanged", id, original, []any{target}, []any{"public"}},
		{"existing hash", editedID, edited, []any{"other/result.png", target}, []any{"other", "public"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, reply := sendFile(t, httpServer.URL, "replace", token, "blob", tc.data, url.Values{"id": {id}, "path": {target}})
			if status != http.StatusOK {
				t.Fatalf("replace = %d %v", status, reply)
			}
			item := reply["data"].(map[string]any)
			if item["id"] != tc.wantID || item["path"] != target || item["name"] != "target" || item["modification_time"] != float64(targetTime.UnixMilli()) {
				t.Fatalf("wrong replacement location: %v", item)
			}
			if !slices.Equal(item["paths"].([]any), tc.paths) || !slices.Equal(item["folders"].([]any), tc.dirs) {
				t.Fatalf("wrong visible paths: %v", item)
			}
		})
	}
}

func TestFilterItemLocationsInTrash(t *testing.T) {
	_, lib, _ := setupAPI(t)
	if lib.Locks.Set(library.LockFolder, "private", "pw", nil) != library.ManageOK ||
		!lib.Locks.RenameFolderPrefix("private", library.TrashPrefix+"private") {
		t.Fatal("failed to move locked folder")
	}
	dto := library.ItemDTO{
		Path:    library.TrashPrefix + "public/test.png",
		Paths:   []string{"public/test.png", "private/sub/test.png"},
		Folders: []string{"public", "private/sub"},
	}
	filterItemLocations(lib.Locks.ZeroGuard(), &dto)
	if !slices.Equal(dto.Paths, []string{"public/test.png"}) || !slices.Equal(dto.Folders, []string{"public"}) {
		t.Fatalf("unexpected trash locations: %v", dto)
	}
}

func TestWriteResponsesHideLockedCopies(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	picture := makePNG(t, color.Black)
	src := filepath.Join(t.TempDir(), "open.png")
	if err := os.WriteFile(src, picture, 0o644); err != nil {
		t.Fatal(err)
	}
	var id string
	for _, path := range []string{"private/deep/secret.png", "public/open.png"} {
		status, reply := sendFile(t, httpServer.URL, "upload", token, filepath.Base(path), picture, url.Values{"folder_path": {library.DirOf(path)}})
		if status != http.StatusOK {
			t.Fatal(reply)
		}
		id = reply["data"].(map[string]any)["item"].(map[string]any)["id"].(string)
	}
	if outcome := lib.Locks.Set(library.LockFolder, "private", "pw", nil); outcome != library.ManageOK {
		t.Fatal(outcome)
	}
	check := func(item map[string]any, folder string) {
		t.Helper()
		path := folder + "/open.png"
		if item["id"] != id || item["path"] != path || item["name"] != "open" ||
			!slices.Equal(item["paths"].([]any), []any{path}) || !slices.Equal(item["folders"].([]any), []any{folder}) {
			t.Fatalf("wrong write projection: %v", item)
		}
	}
	for _, skip := range []string{"true", "false"} {
		status, reply := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, map[string]any{
			"path": src, "folder_path": "public", "skip_existing": skip == "true", "tags": []string{"same"},
		})
		if status != http.StatusOK {
			t.Fatal(reply)
		}
		check(reply["data"].(map[string]any)["item"].(map[string]any), "public")
		status, reply = sendFile(t, httpServer.URL, "upload", token, "open.png", picture, url.Values{
			"folder_path": {"public"}, "skip_existing": {skip}, "tags": {"same"},
		})
		if status != http.StatusOK {
			t.Fatal(reply)
		}
		check(reply["data"].(map[string]any)["item"].(map[string]any), "public")
	}
	update := func(patch map[string]any, want int) map[string]any {
		t.Helper()
		patch["id"] = id
		status, reply := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/update", token, patch)
		if status != want {
			t.Fatalf("update = %d %v", status, reply)
		}
		if want == http.StatusForbidden {
			if reply["data"] != nil || reply["error"].(map[string]any)["code"] != CodeLocked {
				t.Fatalf("expected LOCKED without metadata: %v", reply)
			}
			return nil
		}
		return reply["data"].(map[string]any)
	}
	update(map[string]any{"path": "private/deep/secret.png", "star": 5}, 403)
	check(update(map[string]any{"star": 3}, 200), "public")
	check(update(map[string]any{"folder_path": "private"}, 200), "private")
	update(map[string]any{"star": 5}, 403)
	if dto, _ := lib.Index.GetDTO(id); dto.Star != 3 || dto.Path != "private/deep/secret.png" {
		t.Fatalf("locked copy was changed: %+v", dto)
	}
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
	if lib.Index.Count(library.LockGuard{}) != 0 {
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
		{"large declared length", 5 << 30, 0, http.StatusOK},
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

func TestReplaceKeepsImageLimit(t *testing.T) {
	server, _, token := setupAPI(t)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/item/replace", nil)
	req.ContentLength = 256<<20 + 1
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	server.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusRequestEntityTooLarge || !bytes.Contains(w.Body.Bytes(), []byte("256 MiB")) {
		t.Fatalf("replace limit: %d %s", w.Code, w.Body)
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
