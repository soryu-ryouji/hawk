package api

import (
	"encoding/json"
	"fmt"
	"image/color"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func getWithUnlock(
	t *testing.T,
	base, path, token, unlock string,
) (int, map[string]any, http.Header) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, base+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if unlock != "" {
		req.Header.Set("X-Hawk-Unlock", unlock)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var envelope map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&envelope)
	return resp.StatusCode, envelope, resp.Header
}

func TestLockedItemMediaAndDetailHTTP(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	data := makePNG(t, color.RGBA{R: 20, G: 80, B: 200, A: 255})
	add := func(folder, name string) map[string]any {
		t.Helper()
		status, envelope := sendFile(t, httpServer.URL, "upload", token, name+".png", data, url.Values{"folder_path": {folder}})
		if status != http.StatusOK {
			t.Fatalf("add %s/%s status=%d body=%v", folder, name, status, envelope)
		}
		return envelope["data"].(map[string]any)["item"].(map[string]any)
	}
	first := add("locked/a", "one")
	second := add("locked/b", "two")
	id := first["id"].(string)
	if second["id"] != id {
		t.Fatalf("same content has different ids: %v != %v", second["id"], id)
	}
	firstPath := first["path"].(string)
	const secondPath = "locked/b/two.png"
	if firstPath != "locked/a/one.png" {
		t.Fatalf("first path = %q", firstPath)
	}

	status, envelope := request(t, httpServer.URL, http.MethodPost, "/api/v1/lock/set", token, map[string]any{
		"dimension": "folder",
		"name":      "locked",
		"password":  "secret",
	})
	if status != http.StatusOK {
		t.Fatalf("lock set status=%d body=%v", status, envelope)
	}
	status, envelope = sendFile(t, httpServer.URL, "replace", token, "blob", makePNG(t, color.Black), url.Values{"id": {id}, "path": {secondPath}})
	if status != http.StatusForbidden || envelope["error"].(map[string]any)["code"] != CodeLocked {
		t.Fatalf("locked replace=%d %v", status, envelope)
	}
	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/lock/unlock", token, map[string]any{
		"dimension": "folder",
		"name":      "locked",
		"password":  "secret",
	})
	if status != http.StatusOK {
		t.Fatalf("unlock status=%d body=%v", status, envelope)
	}
	ticket := envelope["data"].(map[string]any)["unlock_token"].(string)

	thumbnailPath := fmt.Sprintf("/api/v1/item/thumbnail?id=%s&size=512", url.QueryEscape(id))
	filePath := fmt.Sprintf("/api/v1/item/file?id=%s", url.QueryEscape(id))
	detailPath := fmt.Sprintf(
		"/api/v1/item/detail?id=%s&path=%s", url.QueryEscape(id), url.QueryEscape(secondPath))
	for _, tc := range []struct {
		name string
		path string
	}{
		{name: "thumbnail", path: thumbnailPath},
		{name: "file", path: filePath},
		{name: "detail", path: detailPath},
	} {
		t.Run("without_ticket/"+tc.name, func(t *testing.T) {
			status, envelope, header := getWithUnlock(t, httpServer.URL, tc.path, token, "")
			if status != http.StatusForbidden {
				t.Fatalf("status=%d body=%v", status, envelope)
			}
			errorPayload := envelope["error"].(map[string]any)
			if errorPayload["code"] != CodeLocked {
				t.Fatalf("error code = %v", errorPayload["code"])
			}
			if tc.name != "detail" && header.Get("Cache-Control") != "no-store" {
				t.Fatalf("Cache-Control = %q", header.Get("Cache-Control"))
			}
		})
	}

	unlockQuery := "&unlock=" + url.QueryEscape(ticket)
	thumbnailWithTicket := thumbnailPath + unlockQuery
	fileWithTicket := filePath + unlockQuery

	deadline := time.Now().Add(10 * time.Second)
	for {
		status, envelope, header := getWithUnlock(t, httpServer.URL, thumbnailWithTicket, token, "")
		if status == http.StatusOK {
			if header.Get("Content-Type") != "image/webp" {
				t.Fatalf("thumbnail Content-Type = %q", header.Get("Content-Type"))
			}
			if header.Get("Cache-Control") != "private, max-age=31536000, immutable" {
				t.Fatalf("thumbnail Cache-Control = %q", header.Get("Cache-Control"))
			}
			if header.Get("Vary") != "Authorization, Cookie, X-Hawk-Unlock" {
				t.Fatalf("thumbnail Vary = %q", header.Get("Vary"))
			}
			break
		}
		if status != http.StatusNotFound {
			t.Fatalf("unlocked thumbnail status=%d body=%v", status, envelope)
		}
		if header.Get("Cache-Control") != "no-store" {
			t.Fatalf("pending thumbnail Cache-Control = %q", header.Get("Cache-Control"))
		}
		if time.Now().After(deadline) {
			t.Fatal("unlocked thumbnail generation timed out")
		}
		time.Sleep(100 * time.Millisecond)
	}

	status, _, header := getWithUnlock(t, httpServer.URL, fileWithTicket, token, "")
	if status != http.StatusOK {
		t.Fatalf("unlocked file status=%d", status)
	}
	if header.Get("Content-Type") != "image/png" {
		t.Fatalf("file Content-Type = %q", header.Get("Content-Type"))
	}
	if header.Get("Cache-Control") != "private, max-age=31536000, immutable" {
		t.Fatalf("file Cache-Control = %q", header.Get("Cache-Control"))
	}
	if header.Get("Vary") != "Authorization, Cookie, X-Hawk-Unlock" {
		t.Fatalf("file Vary = %q", header.Get("Vary"))
	}

	status, envelope, _ = getWithUnlock(t, httpServer.URL, detailPath, token, ticket)
	if status != http.StatusOK {
		t.Fatalf("unlocked detail status=%d body=%v", status, envelope)
	}
	detail := envelope["data"].(map[string]any)
	if detail["path"] != secondPath {
		t.Fatalf("detail path = %v, want %q", detail["path"], secondPath)
	}

	status, envelope, _ = getWithUnlock(
		t, httpServer.URL, "/api/v1/item/detail?id="+url.QueryEscape(id), token, ticket)
	if status != http.StatusOK {
		t.Fatalf("main detail status=%d body=%v", status, envelope)
	}
	detail = envelope["data"].(map[string]any)
	if detail["path"] != firstPath {
		t.Fatalf("main detail path = %v, want %q", detail["path"], firstPath)
	}

	if err := os.Remove(filepath.Join(lib.Paths.ThumbnailsDir, "512", id+".webp")); err != nil {
		t.Fatal(err)
	}
	status, _, header = getWithUnlock(t, httpServer.URL, thumbnailWithTicket, token, "")
	if status != http.StatusNotFound {
		t.Fatalf("missing thumbnail status=%d", status)
	}
	if header.Get("Cache-Control") != "no-store" {
		t.Fatalf("missing thumbnail Cache-Control = %q", header.Get("Cache-Control"))
	}

	for _, rel := range []string{firstPath, secondPath} {
		abs, ok := lib.Paths.ToAbsolute(rel)
		if !ok {
			t.Fatalf("resolve %q", rel)
		}
		if err := os.Remove(abs); err != nil {
			t.Fatal(err)
		}
	}
	status, _, header = getWithUnlock(t, httpServer.URL, fileWithTicket, token, "")
	if status != http.StatusNotFound {
		t.Fatalf("missing file status=%d", status)
	}
	if header.Get("Cache-Control") != "no-store" {
		t.Fatalf("missing file Cache-Control = %q", header.Get("Cache-Control"))
	}
}
