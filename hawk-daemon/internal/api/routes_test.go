package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/auth"
)

func TestRouteBoundaries(t *testing.T) {
	local, lib, admin := setupAPI(t)
	lan := NewLANSupervisor(local)
	entry, err := local.Auth.Keys.Create(auth.KeyRequest{Label: "browser"})
	key := entry.Secret
	if err != nil {
		t.Fatal(err)
	}
	dist := t.TempDir()
	if err := os.WriteFile(filepath.Join(dist, "index.html"), []byte("web app"), 0600); err != nil {
		t.Fatal(err)
	}
	handlers := map[ListenerMode]http.Handler{}
	for _, mode := range []ListenerMode{ModeLocal, ModeWeb, ModePeer} {
		server := NewServer(lib, local.Auth, mode, dist)
		server.LAN = lan
		handlers[mode] = server.Handler()
	}
	for _, tc := range []struct {
		mode                     ListenerMode
		method, path, credential string
		want                     int
	}{
		{ModeWeb, "GET", "/", "", 200},
		{ModeWeb, "GET", "/api/v1/unknown", "", 404},
		{ModeWeb, "PUT", "/api/v1/item/count", key, 405},
		{ModeWeb, "HEAD", "/api/v1/library/info", key, 200},
		{ModeWeb, "PATCH", "/api/v1/library/info", key, 403},
		{ModeWeb, "GET", "/api/v1/app/lan/connection-info", key, 404},
		{ModePeer, "GET", "/api/v1/app/lan/connection-info", "", 200},
		{ModePeer, "GET", "/api/v1/ai/status", "", 401},
		{ModePeer, "POST", "/api/v1/ai/search", "bad", 401},
		{ModePeer, "GET", "/api/v1/ai/status", key, 200},
		{ModeWeb, "GET", "/api/v1/ai/status", key, 404},
		{ModeLocal, "POST", "/api/v1/ai/search", admin, 404},
		{ModePeer, "GET", "/api/v1/app/lan/pair-requests", "", 401},
		{ModePeer, "GET", "/api/v1/app/lan/pair-requests", key, 403},
		{ModePeer, "GET", "/api/v1/app/lan/pair-requests/unknown", "", 200},
		{ModePeer, "POST", "/api/v1/app/lan/pair-requests/unknown/decision", key, 403},
		{ModePeer, "POST", "/api/v1/app/session", key, 404},
		{ModeLocal, "POST", "/api/v1/app/session", admin, 404},
		{ModeLocal, "POST", "/api/v1/app/lan/pair-requests", admin, 405},
		{ModeLocal, "DELETE", "/api/v1/app/lan/device-keys/unknown", key, 403},
		{ModeLocal, "GET", "/api/v1/item/file?token=" + admin, "", 401},
		{ModeLocal, "POST", "/api/v1/item/upload?token=" + admin, "", 401},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		if tc.credential != "" {
			req.Header.Set("Authorization", "Bearer "+tc.credential)
		}
		w := httptest.NewRecorder()
		handlers[tc.mode].ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Errorf("mode=%d %s %s: status=%d want=%d body=%s", tc.mode, tc.method, tc.path, w.Code, tc.want, w.Body)
		}
	}
}

func TestWebSessionLifecycle(t *testing.T) {
	local, lib, _ := setupAPI(t)
	key, err := local.Auth.Keys.Create(auth.KeyRequest{Label: "browser"})
	secret := key.Secret
	if err != nil {
		t.Fatal(err)
	}
	web := NewServer(lib, local.Auth, ModeWeb, "").Handler()
	const path = "/api/v1/app/session"
	const origin = "http://example.com"
	login := func() *http.Cookie {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", path, strings.NewReader(`{"access_key":"`+secret+`"}`))
		r.Header.Set("Content-Type", "application/json")
		web.ServeHTTP(w, r)
		cookies := w.Result().Cookies()
		if w.Code != 200 || len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode || cookies[0].MaxAge <= 0 {
			t.Fatalf("login status=%d cookies=%v", w.Code, cookies)
		}
		return cookies[0]
	}
	cookie := login()
	check := func(method, url, bearer, client, from string, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, url, strings.NewReader("{}"))
		r.AddCookie(cookie)
		if bearer != "" {
			r.Header.Set("Authorization", bearer)
		}
		r.Header.Set("X-Hawk-Client", client)
		r.Header.Set("Origin", from)
		w := httptest.NewRecorder()
		web.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: status=%d want=%d body=%s", method, url, w.Code, want, w.Body)
		}
		return w
	}
	const list = "/api/v1/item/list"
	check("POST", list, "", "", "", 403)
	check("POST", list, "", "web", "http://other.example", 403)
	check("POST", list, "", "", origin, 403)
	check("POST", list, "Bearer invalid", "web", origin, 401)
	check("POST", list, "Basic invalid", "", "", 401)
	check("POST", list, "Bearer "+secret, "", "", 200)
	check("POST", list, "", "web", origin, 200)
	check("DELETE", path, "", "", "", 403)
	check("DELETE", path, "Bearer "+secret, "web", origin, 401)
	out := check("DELETE", path, "", "web", origin, 200)
	if cookies := out.Result().Cookies(); len(cookies) != 1 || cookies[0].MaxAge >= 0 {
		t.Fatal("退出后未清空 Cookie")
	}
	check("GET", "/api/v1/app/info", "", "", "", 401)
	cookie = login()
	if _, err := local.Auth.Keys.Remove(key.ID); err != nil {
		t.Fatal(err)
	}
	check("GET", "/api/v1/app/info", "", "", "", 401)
}

func TestPairExpiry(t *testing.T) {
	server, lib, _ := setupAPI(t)
	lan := NewLANSupervisor(server)
	peer := NewServer(lib, server.Auth, ModePeer, "")
	peer.LAN = lan
	handler := peer.Handler()
	for _, state := range []string{"pending", "approved", "denied"} {
		lan.pairs["id"] = &pairTicket{ID: "id", State: state, KeyID: "key", ExpiresAt: time.Now().Add(-time.Second)}
		r := httptest.NewRequest("GET", "/api/v1/app/lan/pair-requests/id", nil)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if len(lan.pairs) != 0 || !strings.Contains(w.Body.String(), `"status":"expired"`) || strings.Contains(w.Body.String(), "access_key") {
			t.Fatalf("state=%s body=%s", state, w.Body)
		}
	}
}

func TestWebLogoutStopsExistingEventStream(t *testing.T) {
	local, lib, _ := setupAPI(t)
	key, err := local.Auth.Keys.Create(auth.KeyRequest{Label: "browser"})
	if err != nil {
		t.Fatal(err)
	}
	web := httptest.NewServer(NewServer(lib, local.Auth, ModeWeb, "").Handler())
	defer web.Close()
	session := local.Auth.CreateWebSession(key)
	req, err := http.NewRequest("GET", web.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: session})
	client := web.Client()
	client.Timeout = 3 * time.Second
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	local.Auth.DeleteWebSession(session)
	lib.Bus.Publish("after.logout", "private")
	data, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != 200 || !strings.Contains(string(data), ": connected") || strings.Contains(string(data), "after.logout") {
		t.Fatalf("SSE after logout status=%d err=%v body=%s", resp.StatusCode, err, data)
	}
}
