package api

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/auth"
)

func TestPeerAI(t *testing.T) {
	local, lib, _ := setupAPI(t)
	key, err := local.Auth.Keys.Create(auth.KeyRequest{Label: "desktop"})
	if err != nil {
		t.Fatal(err)
	}
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer private-ai" || r.Header.Get("Cookie") != "" || r.Header.Get("X-Hawk-Unlock") != "" {
			t.Error("unexpected forwarded headers")
		}
		switch r.URL.Path {
		case "/status":
			writeJSON(w, 200, map[string]any{"enabled": true, "ready": true, "progress": 0.75, "internal": "omitted"})
		case "/search":
			var input struct {
				Text string `json:"text"`
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Text == "" {
				w.WriteHeader(400)
				return
			}
			if input.Text == "redirect" {
				http.Redirect(w, r, "/status", 307)
				return
			}
			writeJSON(w, 200, aiSearchResult{IDs: []string{"b", "a"}})
		default:
			t.Errorf("unexpected route %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer provider.Close()
	peer := NewServer(lib, local.Auth, ModePeer, "")
	peer.AI = NewAIProvider(provider.Listener.Addr().(*net.TCPAddr).Port, "private-ai")
	server := httptest.NewServer(peer.Handler())
	defer server.Close()
	code, status := request(t, server.URL, "GET", "/api/v1/ai/status", key.Secret, nil)
	if code != 200 {
		t.Fatal(code, status)
	}
	data := status["data"].(map[string]any)
	if data["ready"] != true || data["progress"] != 0.75 || data["internal"] != nil {
		t.Fatal(data)
	}
	for _, tc := range []struct {
		text string
		want int
	}{{"蓝色", 200}, {"", 400}, {"redirect", 503}, {strings.Repeat("a", 2<<20), 400}} {
		code, res := request(t, server.URL, "POST", "/api/v1/ai/search", key.Secret, map[string]any{"text": tc.text})
		if code != tc.want {
			t.Fatalf("got %d want %d: %v", code, tc.want, res)
		}
		if code == 200 {
			ids := res["data"].(map[string]any)["ids"].([]any)
			if len(ids) != 2 || ids[0] != "b" || ids[1] != "a" {
				t.Fatal(ids)
			}
		}
	}
	provider.Close()
	code, _ = request(t, server.URL, "POST", "/api/v1/ai/search", key.Secret, map[string]any{"text": "blue"})
	if code != 503 {
		t.Fatal(code)
	}
}
