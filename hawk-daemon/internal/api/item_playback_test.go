package api

import (
	"bytes"
	"encoding/json"
	"image/color"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/auth"
	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func fileRequest(t *testing.T, method, target, token string, headers map[string]string, cookie *http.Cookie) (int, http.Header, []byte) {
	t.Helper()
	req, err := http.NewRequest(method, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, resp.Header, body
}

func createPlayback(t *testing.T, base, token, id, path, unlock string) (int, map[string]any) {
	t.Helper()
	body, err := json.Marshal(map[string]string{"id": id, "path": path})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, base+"/api/v1/item/playback", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	if unlock != "" {
		req.Header.Set("X-Hawk-Unlock", unlock)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var envelope map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&envelope); err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, envelope
}

func TestItemFilePathRangeHEADAndLocationLock(t *testing.T) {
	server, _, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	data := []byte("0123456789abcdef-video")
	var id string
	for _, tc := range []struct{ folder, name string }{{"open", "one"}, {"locked", "two"}} {
		status, envelope := sendFile(t, httpServer.URL, "upload", token, tc.name+".mp4", data, url.Values{"folder_path": {tc.folder}})
		if status != http.StatusOK {
			t.Fatalf("upload status=%d body=%v", status, envelope)
		}
		id = envelope["data"].(map[string]any)["item"].(map[string]any)["id"].(string)
	}
	status, envelope := request(t, httpServer.URL, http.MethodPost, "/api/v1/lock/set", token, map[string]any{
		"dimension": "folder", "name": "locked", "password": "secret",
	})
	if status != http.StatusOK {
		t.Fatal(envelope)
	}
	fileURL := func(path string) string {
		return httpServer.URL + "/api/v1/item/file?id=" + url.QueryEscape(id) + "&path=" + url.QueryEscape(path)
	}
	openURL := fileURL("open/one.mp4")
	statusCode, header, body := fileRequest(t, http.MethodGet, openURL, token, nil, nil)
	if statusCode != http.StatusOK || !bytes.Equal(body, data) || header.Get("Content-Type") != "video/mp4" ||
		header.Get("Accept-Ranges") != "bytes" || header.Get("Cache-Control") != privateMediaCacheControl ||
		header.Get("Vary") != mediaCacheVary {
		t.Fatalf("GET status=%d header=%v body=%q", statusCode, header, body)
	}
	statusCode, header, body = fileRequest(t, http.MethodHead, openURL, token, nil, nil)
	if statusCode != http.StatusOK || len(body) != 0 || header.Get("Content-Length") != strconv.Itoa(len(data)) ||
		header.Get("Content-Type") != "video/mp4" || header.Get("Cache-Control") != privateMediaCacheControl ||
		header.Get("Vary") != mediaCacheVary {
		t.Fatalf("HEAD status=%d header=%v body=%q", statusCode, header, body)
	}
	statusCode, header, body = fileRequest(t, http.MethodGet, openURL, token, map[string]string{"Range": "bytes=2-5"}, nil)
	if statusCode != http.StatusPartialContent || !bytes.Equal(body, data[2:6]) ||
		header.Get("Content-Range") != "bytes 2-5/"+strconv.Itoa(len(data)) ||
		header.Get("Cache-Control") != privateMediaCacheControl || header.Get("Vary") != mediaCacheVary {
		t.Fatalf("Range status=%d header=%v body=%q", statusCode, header, body)
	}
	statusCode, header, _ = fileRequest(t, http.MethodGet, openURL, token, map[string]string{"Range": "bytes=9999-"}, nil)
	if statusCode != http.StatusRequestedRangeNotSatisfiable || header.Get("Content-Range") != "bytes */"+strconv.Itoa(len(data)) || header.Get("Cache-Control") != "no-store" {
		t.Fatalf("416 status=%d header=%v", statusCode, header)
	}
	lockedURL := fileURL("locked/two.mp4")
	statusCode, header, _ = fileRequest(t, http.MethodGet, lockedURL, token, nil, nil)
	if statusCode != http.StatusForbidden || header.Get("Cache-Control") != "no-store" {
		t.Fatalf("locked path status=%d header=%v", statusCode, header)
	}
	statusCode, _, _ = fileRequest(t, http.MethodGet, openURL, token, nil, nil)
	if statusCode != http.StatusOK {
		t.Fatalf("another locked position blocked open path: %d", statusCode)
	}
	outcome, unlock := server.Lib.Locks.Unlock(library.LockFolder, "locked", "secret")
	if outcome != library.UnlockGranted {
		t.Fatal("unlock failed")
	}
	statusCode, header, body = fileRequest(t, http.MethodGet, lockedURL, token, map[string]string{"X-Hawk-Unlock": unlock}, nil)
	if statusCode != http.StatusOK || !bytes.Equal(body, data) ||
		header.Get("Cache-Control") != privateMediaCacheControl ||
		header.Get("Vary") != "Authorization, Cookie, X-Hawk-Unlock" {
		t.Fatalf("unlocked path status=%d header=%v body=%q", statusCode, header, body)
	}
	for _, tc := range []struct {
		name, target, token string
		want                int
	}{
		{name: "missing_path", target: fileURL("missing.mp4"), token: token, want: http.StatusNotFound},
		{name: "unauthorized", target: openURL, want: http.StatusUnauthorized},
	} {
		statusCode, header, _ = fileRequest(t, http.MethodGet, tc.target, tc.token, nil, nil)
		if statusCode != tc.want || header.Get("Cache-Control") != "no-store" {
			t.Errorf("%s status=%d header=%v", tc.name, statusCode, header)
		}
	}
}

func TestPlaybackBearerCookieBindingDeleteAndRevocation(t *testing.T) {
	local, _, _ := setupAPI(t)
	key, err := local.Auth.Keys.Create(auth.KeyRequest{Label: "native"})
	if err != nil {
		t.Fatal(err)
	}
	otherKey, err := local.Auth.Keys.Create(auth.KeyRequest{Label: "other"})
	if err != nil {
		t.Fatal(err)
	}
	peer := httptest.NewServer(NewServer(local.Lib, local.Auth, ModePeer, "").Handler())
	defer peer.Close()
	data := []byte("native-playback-video")
	var id string
	for _, path := range []string{"videos/a.mp4", "videos/b.mp4"} {
		folder := "videos"
		status, envelope := sendFile(t, peer.URL, "upload", key.Secret, path[len("videos/"):], data, url.Values{"folder_path": {folder}})
		if status != http.StatusOK {
			t.Fatalf("upload status=%d body=%v", status, envelope)
		}
		id = envelope["data"].(map[string]any)["item"].(map[string]any)["id"].(string)
	}
	status, envelope := createPlayback(t, peer.URL, key.Secret, id, "videos/a.mp4", "")
	if status != http.StatusOK {
		t.Fatalf("create status=%d body=%v", status, envelope)
	}
	playback := envelope["data"].(map[string]any)
	rawURL := playback["url"].(string)
	if !strings.HasPrefix(rawURL, "item/file?") || strings.Contains(rawURL, key.Secret) || strings.Contains(rawURL, "admin-token") {
		t.Fatalf("playback URL = %q", rawURL)
	}
	expiresAt := int64(playback["expires_at"].(float64))
	if expiresAt <= time.Now().UnixMilli() {
		t.Fatalf("expires_at = %d", expiresAt)
	}
	relative, err := url.Parse(rawURL)
	if err != nil || relative.Path != "item/file" || relative.Query().Get("id") != id || relative.Query().Get("path") != "videos/a.mp4" || len(relative.Query().Get("playback")) != 64 {
		t.Fatalf("relative URL = %+v, %v", relative, err)
	}
	ticket := relative.Query().Get("playback")
	playbackURL := peer.URL + "/api/v1/" + rawURL
	statusCode, header, body := fileRequest(t, http.MethodGet, playbackURL, "", nil, nil)
	if statusCode != http.StatusOK || !bytes.Equal(body, data) ||
		header.Get("Cache-Control") != privateMediaCacheControl || header.Get("Vary") != mediaCacheVary {
		t.Fatalf("playback GET status=%d body=%q", statusCode, body)
	}
	tampered := *relative
	query := relative.Query()
	query.Set("path", "videos/b.mp4")
	tampered.RawQuery = query.Encode()
	statusCode, header, _ = fileRequest(t, http.MethodGet, peer.URL+"/api/v1/"+tampered.String(), "", nil, nil)
	if statusCode != http.StatusUnauthorized || header.Get("Cache-Control") != "no-store" {
		t.Fatalf("tampered path status=%d header=%v", statusCode, header)
	}
	directURL := peer.URL + "/api/v1/item/file?id=" + url.QueryEscape(id) + "&path=" + url.QueryEscape("videos/a.mp4")
	statusCode, header, _ = fileRequest(t, http.MethodGet, directURL, key.Secret, nil, nil)
	if statusCode != http.StatusOK || header.Get("Cache-Control") != privateMediaCacheControl || header.Get("Vary") != mediaCacheVary {
		t.Fatalf("Bearer file status=%d header=%v", statusCode, header)
	}

	web := httptest.NewServer(NewServer(local.Lib, local.Auth, ModeWeb, "").Handler())
	defer web.Close()
	session := local.Auth.CreateWebSession(key)
	cookie := &http.Cookie{Name: sessionCookieName, Value: session}
	webDirectURL := web.URL + "/api/v1/item/file?id=" + url.QueryEscape(id) + "&path=" + url.QueryEscape("videos/a.mp4")
	statusCode, header, _ = fileRequest(t, http.MethodGet, webDirectURL, "", nil, cookie)
	if statusCode != http.StatusOK || header.Get("Cache-Control") != privateMediaCacheControl || header.Get("Vary") != mediaCacheVary {
		t.Fatalf("Cookie file status=%d header=%v", statusCode, header)
	}
	statusCode, _, _ = fileRequest(t, http.MethodGet, web.URL+"/api/v1/"+rawURL, "", nil, nil)
	if statusCode != http.StatusUnauthorized {
		t.Fatalf("playback crossed peer channel: %d", statusCode)
	}

	status, envelope = request(t, peer.URL, http.MethodDelete, "/api/v1/item/playback/"+ticket, otherKey.Secret, nil)
	if status != http.StatusNotFound {
		t.Fatalf("other subject delete status=%d body=%v", status, envelope)
	}
	status, envelope = request(t, peer.URL, http.MethodDelete, "/api/v1/item/playback/"+ticket, key.Secret, nil)
	if status != http.StatusOK || envelope["status"] != "success" {
		t.Fatalf("owner delete status=%d body=%v", status, envelope)
	}
	if _, exists := envelope["data"]; exists {
		t.Fatalf("DELETE must use SuccessOnly: %v", envelope)
	}
	statusCode, _, _ = fileRequest(t, http.MethodGet, playbackURL, "", nil, nil)
	if statusCode != http.StatusUnauthorized {
		t.Fatalf("deleted playback status=%d", statusCode)
	}

	status, envelope = createPlayback(t, peer.URL, key.Secret, id, "videos/a.mp4", "")
	if status != http.StatusOK {
		t.Fatal(envelope)
	}
	relative, _ = url.Parse(envelope["data"].(map[string]any)["url"].(string))
	playbackURL = peer.URL + "/api/v1/" + relative.String()
	if _, err := local.Auth.Keys.Remove(key.ID); err != nil {
		t.Fatal(err)
	}
	statusCode, header, _ = fileRequest(t, http.MethodGet, playbackURL, "", nil, nil)
	if statusCode != http.StatusUnauthorized || header.Get("Cache-Control") != "no-store" {
		t.Fatalf("revoked playback status=%d header=%v", statusCode, header)
	}
}

func TestPlaybackRechecksLocksAndCarriesUnlock(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	status, envelope := sendFile(t, httpServer.URL, "upload", token, "clip.mp4", []byte("video"), url.Values{"folder_path": {"private"}})
	if status != http.StatusOK {
		t.Fatal(envelope)
	}
	id := envelope["data"].(map[string]any)["item"].(map[string]any)["id"].(string)
	status, envelope = createPlayback(t, httpServer.URL, token, id, "private/clip.mp4", "")
	if status != http.StatusOK {
		t.Fatal(envelope)
	}
	rawURL := envelope["data"].(map[string]any)["url"].(string)
	if outcome := lib.Locks.Set(library.LockFolder, "private", "secret", nil); outcome != library.ManageOK {
		t.Fatal("lock failed")
	}
	statusCode, header, _ := fileRequest(t, http.MethodGet, httpServer.URL+"/api/v1/"+rawURL, "", nil, nil)
	if statusCode != http.StatusForbidden || header.Get("Cache-Control") != "no-store" {
		t.Fatalf("new lock not rechecked: %d %v", statusCode, header)
	}
	outcome, unlock := lib.Locks.Unlock(library.LockFolder, "private", "secret")
	if outcome != library.UnlockGranted {
		t.Fatal("unlock failed")
	}
	unlockedPlayback, _ := url.Parse(rawURL)
	query := unlockedPlayback.Query()
	query.Set("unlock", unlock)
	unlockedPlayback.RawQuery = query.Encode()
	statusCode, _, _ = fileRequest(t, http.MethodGet, httpServer.URL+"/api/v1/"+unlockedPlayback.String(), "", nil, nil)
	if statusCode != http.StatusOK {
		t.Fatalf("unlocked playback status=%d", statusCode)
	}
	status, envelope = createPlayback(t, httpServer.URL, token, id, "private/clip.mp4", "")
	if status != http.StatusForbidden {
		t.Fatalf("locked create status=%d body=%v", status, envelope)
	}
	status, envelope = createPlayback(t, httpServer.URL, token, id, "private/clip.mp4", unlock)
	if status != http.StatusOK {
		t.Fatalf("unlocked create status=%d body=%v", status, envelope)
	}
	rawURL = envelope["data"].(map[string]any)["url"].(string)
	parsed, _ := url.Parse(rawURL)
	if parsed.Query().Get("unlock") != unlock {
		t.Fatalf("playback URL lacks unlock: %q", rawURL)
	}
	statusCode, _, _ = fileRequest(t, http.MethodGet, httpServer.URL+"/api/v1/"+rawURL, "", nil, nil)
	if statusCode != http.StatusOK {
		t.Fatalf("URL unlock playback status=%d", statusCode)
	}
}

func TestResourceKindAndMediaInItemAndSkeletonHTTP(t *testing.T) {
	server, _, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	status, envelope := sendFile(t, httpServer.URL, "upload", token, "clip.mp4", []byte("video"), url.Values{})
	if status != http.StatusOK {
		t.Fatal(envelope)
	}
	item := envelope["data"].(map[string]any)["item"].(map[string]any)
	if item["resource_kind"] != "video" || item["media"].(map[string]any)["status"] != "pending" || item["media"].(map[string]any)["mime_type"] != "video/mp4" {
		t.Fatalf("video item = %v", item)
	}
	id := item["id"].(string)
	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/skeleton", token, map[string]any{"ids": []string{id}})
	if status != http.StatusOK {
		t.Fatal(envelope)
	}
	skeleton := envelope["data"].(map[string]any)["items"].([]any)[0].(map[string]any)
	if skeleton["resource_kind"] != "video" || skeleton["media"].(map[string]any)["mime_type"] != "video/mp4" {
		t.Fatalf("video skeleton = %v", skeleton)
	}
	status, envelope = sendFile(t, httpServer.URL, "upload", token, "pixel.png", makePNG(t, color.White), url.Values{})
	if status != http.StatusOK {
		t.Fatal(envelope)
	}
	image := envelope["data"].(map[string]any)["item"].(map[string]any)
	if image["resource_kind"] != "image" {
		t.Fatalf("image item = %v", image)
	}
	if _, exists := image["media"]; exists {
		t.Fatalf("image must omit media: %v", image)
	}
}
