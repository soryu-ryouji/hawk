package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/auth"
	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func makePNG(t *testing.T, c color.Color) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 24, 16))
	for y := 0; y < 16; y++ {
		for x := 0; x < 24; x++ {
			img.Set(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func setupAPI(t *testing.T) (*Server, *library.Library, string) {
	t.Helper()
	dir := t.TempDir()
	root := filepath.Join(dir, "lib")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	lib, err := library.OpenLibrary(root, filepath.Join(dir, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	lib.Start()
	t.Cleanup(lib.Close)
	identityDir := filepath.Join(dir, "identity")
	identity := auth.BuildIdentity("test-host", lib.Paths.Root, lib.LibraryKey(), lib.LibraryName())
	svc, err := auth.NewService("admin-token", identityDir, identity)
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer(lib, svc, ModeLocal, "")
	return server, lib, "admin-token"
}

func TestLibraryCounts(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	abs := filepath.Join(lib.Paths.Root, "cover.png")
	if err := os.WriteFile(abs, makePNG(t, color.White), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.UpsertFile(abs, "", false); err != nil {
		t.Fatal(err)
	}
	status, response := request(t, httpServer.URL, "GET", "/api/v1/library/counts", token, nil)
	counts, ok := response["data"].(map[string]any)
	if status != 200 || !ok || counts["all"] != float64(1) || counts["trash"] != float64(0) {
		t.Fatalf("counts status=%d response=%v", status, response)
	}
}

func request(t *testing.T, base, method, path, token string, body any) (int, map[string]any) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, base+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var envelope map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&envelope)
	return resp.StatusCode, envelope
}

func sendFile(t *testing.T, base, endpoint, token, filename string, data []byte, fields url.Values) (int, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	for key, values := range fields {
		for _, value := range values {
			if err := writer.WriteField(key, value); err != nil {
				t.Fatal(err)
			}
		}
	}
	part, err := writer.CreateFormFile("file", filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(data); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, base+"/api/v1/item/"+endpoint, &buf)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var envelope map[string]any
	if err = json.NewDecoder(resp.Body).Decode(&envelope); err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, envelope
}

func TestItemLifecycleHTTP(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	data := makePNG(t, color.RGBA{R: 200, G: 20, B: 20, A: 255})
	status, envelope := sendFile(t, httpServer.URL, "upload", token, "sample.png", data, url.Values{
		"tags": {"red", "bright"}, "categories": {"test", "sample"}, "annotation": {"备注"}, "website": {"https://example.org/test"},
	})
	if status != 200 || envelope["status"] != "success" {
		t.Fatalf("add status=%d body=%v", status, envelope)
	}
	item := envelope["data"].(map[string]any)["item"].(map[string]any)
	id := item["id"].(string)
	if item["url"] != "https://example.org/test" || item["annotation"] != "备注" || len(item["tags"].([]any)) != 2 || len(item["categories"].([]any)) != 2 {
		t.Fatalf("multipart metadata=%v", item)
	}

	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/list", token, map[string]any{"tags": []string{"red"}})
	if status != 200 {
		t.Fatalf("list status=%d body=%v", status, envelope)
	}
	total := envelope["data"].(map[string]any)["total"].(float64)
	if total != 1 {
		t.Fatalf("total = %v", total)
	}

	// 缩略图异步生成：轮询到 200
	deadline := time.Now().Add(10 * time.Second)
	for {
		req, err := http.NewRequest(http.MethodGet, fmt.Sprintf("%s/api/v1/item/thumbnail?id=%s&size=512", httpServer.URL, id), nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == 200 {
				if resp.Header.Get("Content-Type") != "image/webp" {
					t.Fatalf("content-type = %s", resp.Header.Get("Content-Type"))
				}
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("缩略图生成超时")
		}
		time.Sleep(100 * time.Millisecond)
	}

	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/delete", token, map[string]any{"id": id})
	if status != 200 {
		t.Fatalf("delete status=%d body=%v", status, envelope)
	}
	t.Logf("locations after delete: %+v", lib.Index.ItemLocations(id, nil))
	t.Logf("trash query: %+v", lib.Index.Query(library.ItemQuery{InTrash: true}))
	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/list", token, map[string]any{"in_trash": true})
	if status != 200 || envelope["data"].(map[string]any)["total"].(float64) != 1 {
		t.Fatalf("trash list = %v", envelope)
	}
	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/restore", token, map[string]any{"id": id})
	if status != 200 {
		t.Fatalf("restore status=%d body=%v", status, envelope)
	}
	if count := lib.Index.Count(library.LockGuard{}); count != 1 {
		t.Fatalf("count after restore = %d", count)
	}
}

func TestAppendMetadata(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	status, env := sendFile(t, httpServer.URL, "upload", token, "merge.png", makePNG(t, color.White), url.Values{})
	if status != 200 {
		t.Fatal(env)
	}
	id := env["data"].(map[string]any)["item"].(map[string]any)["id"].(string)
	update := func(patch map[string]any, want int) {
		t.Helper()
		patch["id"] = id
		status, result := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/update", token, patch)
		if status != want {
			t.Fatalf("status=%d, response=%v", status, result)
		}
	}
	update(map[string]any{"annotation": "手写笔记", "tags": []string{"手工"}, "categories": []string{"参考"}}, 200)
	suggestion := map[string]any{"append_annotation": "  晚霞\n山脉  ", "add_tags": []string{" 手工 ", "日落", "日落"}, "add_categories": []string{"风景"}}
	update(suggestion, 200)
	update(map[string]any{"append_annotation": "其他客户端备注", "add_tags": []string{"远程"}}, 200)
	update(suggestion, 200)
	update(map[string]any{"annotation": "覆盖", "append_annotation": "追加", "name": "不要改名"}, 400)
	update(map[string]any{"tags": []string{}, "add_tags": []string{"冲突"}}, 400)
	update(map[string]any{"categories": []string{}, "add_categories": []string{"冲突"}}, 400)
	item, ok := lib.Index.ItemSnapshot(id)
	if !ok || item.Annotation != "手写笔记\n晚霞\n山脉\n其他客户端备注" || fmt.Sprint(item.Tags) != "[手工 日落 远程]" || fmt.Sprint(item.Categories) != "[参考 风景]" {
		t.Fatalf("合并结果不符 %#v", item)
	}
}

func TestItemBatchMoveSameContentByPosition(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	png := makePNG(t, color.RGBA{R: 200, A: 255})
	var id string
	for _, name := range []string{"a.png", "b.png", "keep.png"} {
		status, result := sendFile(t, httpServer.URL, "upload", token, name, png, url.Values{"folder_path": {"source"}})
		if status != 200 {
			t.Fatal(result)
		}
		id = result["data"].(map[string]any)["item"].(map[string]any)["id"].(string)
	}
	status, response := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/batch_update", token, map[string]any{
		"ids": []string{id, id, id}, "paths": []string{"source/a.png", "source/b.png", "source/missing.png"}, "folder_path": "",
	})
	if status != 200 || response["data"].(map[string]any)["updated"] != float64(2) || len(response["data"].(map[string]any)["missing_ids"].([]any)) != 1 {
		t.Fatal(response)
	}
	for _, path := range []string{"a.png", "b.png", "source/keep.png"} {
		if hash, ok := lib.Index.HashByLocation(path); !ok || hash != id {
			t.Fatalf("missing position %s", path)
		}
	}
}

func TestItemBatchMoveConflictResponse(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	add := func(folder string, c color.Color) string {
		t.Helper()
		status, envelope := sendFile(t, httpServer.URL, "upload", token, "same.png", makePNG(t, c), url.Values{"folder_path": {folder}})
		if status != 200 || envelope["status"] != "success" {
			t.Fatalf("add status=%d body=%v", status, envelope)
		}
		return envelope["data"].(map[string]any)["item"].(map[string]any)["id"].(string)
	}
	sourceID := add("source", color.RGBA{R: 200, G: 20, B: 20, A: 255})
	add("target", color.RGBA{R: 20, G: 200, B: 20, A: 255})

	status, envelope := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/batch_update", token, map[string]any{
		"ids":         []string{sourceID},
		"paths":       []string{"source/same.png"},
		"folder_path": "target",
	})
	if status != 200 {
		t.Fatalf("batch move status=%d body=%v", status, envelope)
	}
	data := envelope["data"].(map[string]any)
	conflicts, ok := data["conflicts"].([]any)
	if !ok || len(conflicts) != 1 || conflicts[0] != "same.png" {
		t.Fatalf("conflicts = %#v, want [same.png]", data["conflicts"])
	}
	if missing := data["missing_ids"].([]any); len(missing) != 0 {
		t.Fatalf("同名冲突不应计入 missing_ids: %#v", missing)
	}
	for _, rel := range []string{"source/same.png", "target/same.png"} {
		if _, err := os.Stat(filepath.Join(lib.Paths.Root, filepath.FromSlash(rel))); err != nil {
			t.Fatalf("冲突时两侧文件都应保留: %s: %v", rel, err)
		}
	}
}

func TestLanSettingsReportActualPeerPort(t *testing.T) {
	server, _, token := setupAPI(t)
	local := httptest.NewServer(server.Handler())
	defer local.Close()
	lan := NewLANSupervisor(server)
	defer lan.Close()
	// 占用首选端口，验证设置不会让客户端把配对地址指向其他进程。
	busy, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	preferred := busy.Addr().(*net.TCPAddr).Port
	code, envelope := request(t, local.URL, http.MethodPut, "/api/v1/app/lan", token, map[string]any{
		"enabled": false, "port": freePort(t), "peer_port": preferred, "peer_enabled": true,
	})
	if code != http.StatusOK {
		t.Fatalf("lan put status=%d body=%v", code, envelope)
	}
	data := envelope["data"].(map[string]any)
	actual := lan.Status().Peer.Port
	if actual == 0 || actual == preferred || data["peer_port"] != float64(preferred) || data["peer_active_port"] != float64(actual) {
		t.Fatalf("配置端口与实际端口未区分: %v", data)
	}
	code, envelope = request(t, local.URL, http.MethodPut, "/api/v1/app/lan", token, map[string]any{
		"enabled": false, "port": data["port"], "peer_port": preferred, "peer_enabled": false,
	})
	if code != 200 || lan.Status().Peer.Active || envelope["data"].(map[string]any)["peer_enabled"] != false {
		t.Fatal("停用直连未生效")
	}
	if conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", actual), time.Second); err == nil {
		conn.Close()
		t.Fatal("停用后仍能直连")
	}
	if _, ok := data["active_port"]; ok {
		t.Fatalf("网站已关闭，不应返回监听端口: %v", data)
	}
}

func TestLanKeySessionAndPeer(t *testing.T) {
	server, lib, token := setupAPI(t)
	local := httptest.NewServer(server.Handler())
	defer local.Close()

	status, envelope := request(t, local.URL, http.MethodPost, "/api/v1/app/lan/device-keys", token, map[string]any{
		"label":      "phone",
		"access_key": "custom-key-123456",
	})
	if status != 200 {
		t.Fatalf("create key status=%d body=%v", status, envelope)
	}
	keyData := envelope["data"].(map[string]any)
	if _, ok := keyData["role"]; ok {
		t.Fatalf("设备密钥不应再携带 role: %v", keyData)
	}
	secret := keyData["access_key"].(string)
	if secret != "custom-key-123456" {
		t.Fatalf("自定义密钥未生效: %q", secret)
	}

	lan := NewLANSupervisor(server)
	lib.OnWebChanged = lan.Rebind

	// 设置只提供元数据，只有本机管理员按 ID 查看时才能拿到明文。
	status, envelope = request(t, local.URL, http.MethodGet, "/api/v1/app/lan", token, nil)
	if status != 200 {
		t.Fatalf("lan settings status=%d body=%v", status, envelope)
	}
	keys := envelope["data"].(map[string]any)["keys"].([]any)
	if len(keys) != 1 || keys[0].(map[string]any)["id"] != keyData["id"] {
		t.Fatalf("设备密钥元数据不匹配: %v", keys)
	}
	if bytes.Contains(mustJSON(t, envelope), []byte(secret)) || bytes.Contains(mustJSON(t, envelope), []byte("peer_keys")) {
		t.Fatal("设置包含明文或重复的密钥列表")
	}
	path := "/api/v1/app/lan/device-keys/" + keyData["id"].(string)
	reqKey, err := http.NewRequest(http.MethodGet, local.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	reqKey.Header.Set("Authorization", "Bearer "+token)
	detail, err := http.DefaultClient.Do(reqKey)
	if err != nil {
		t.Fatal(err)
	}
	defer detail.Body.Close()
	var shown struct {
		Data lanAccessKeyDTO `json:"data"`
	}
	if err := json.NewDecoder(detail.Body).Decode(&shown); err != nil {
		t.Fatal(err)
	}
	if detail.StatusCode != 200 || detail.Header.Get("Cache-Control") != "no-store" || shown.Data.AccessKey != secret {
		t.Fatal("按 ID 查看密钥失败或响应可缓存")
	}
	if code, _ := request(t, local.URL, http.MethodGet, path, secret, nil); code != 403 {
		t.Fatalf("非管理员查看密钥: %d", code)
	}

	lan.Start()
	defer lan.Close()

	webPort := freePort(t)
	peerPort := freePort(t)
	status, envelope = request(t, local.URL, http.MethodPut, "/api/v1/app/lan", token, map[string]any{
		"enabled":      true,
		"peer_enabled": true,
		"port":         webPort,
		"peer_port":    peerPort,
	})
	if status != 200 {
		t.Fatalf("lan put status=%d body=%v", status, envelope)
	}
	if data := envelope["data"].(map[string]any); data["active_port"] != float64(webPort) || data["peer_active_port"] != float64(peerPort) {
		t.Fatalf("监听端口不匹配: %v", data)
	}
	lan.Rebind()

	webBase := fmt.Sprintf("http://127.0.0.1:%d", webPort)
	peerBase := fmt.Sprintf("http://127.0.0.1:%d", peerPort)
	waitHTTP(t, peerBase+"/health")

	// 局域网 Web：AccessKey 换 Cookie
	resp, err := http.Post(webBase+"/api/v1/app/session", "application/json",
		bytes.NewReader(mustJSON(t, map[string]any{"access_key": secret})))
	if err != nil {
		t.Fatal(err)
	}
	cookies := resp.Cookies()
	_ = resp.Body.Close()
	if len(cookies) == 0 {
		t.Fatal("未下发 session cookie")
	}
	req, _ := http.NewRequest(http.MethodPost, webBase+"/api/v1/item/list", bytes.NewReader([]byte("{}")))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Hawk-Client", "web")
	req.Header.Set("Origin", webBase)
	req.AddCookie(cookies[0])
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("web cookie list status=%d", resp.StatusCode)
	}

	// Peer 端口 Bearer
	status, envelope = request(t, peerBase, http.MethodGet, "/api/v1/app/info", secret, nil)
	peerInfo := envelope["data"].(map[string]any)
	if status != 200 || peerInfo["channel"] != "lan_peer" {
		t.Fatalf("peer info status=%d body=%v", status, envelope)
	}
	if peerInfo["role"] != "editor" {
		t.Fatalf("局域网凭证应为 editor，实际 %v", peerInfo["role"])
	}

	// 局域网凭证只能上传客户端提供的内容，不能引用服务器文件路径。
	for _, base := range []string{peerBase, webBase} {
		status, envelope = request(t, base, http.MethodPost, "/api/v1/item/add", secret, map[string]any{"path": lib.Paths.ConfigFile})
		if status != http.StatusForbidden {
			t.Fatalf("%s path import=%d %v", base, status, envelope)
		}
		status, envelope = sendFile(t, base, "upload", secret, "blob", makePNG(t, color.White), url.Values{"website": {"https://example.org"}})
		if status != http.StatusOK {
			t.Fatalf("%s upload=%d %v", base, status, envelope)
		}
	}

	// 删除最后一把密钥时关闭网站。再次配对签发第一把密钥后应恢复监听。
	status, _ = request(t, local.URL, http.MethodDelete, path, token, nil)
	if status != 200 || lan.Status().Web.Active {
		t.Fatal("最后一把密钥删除后网站仍在监听或删除失败")
	}

	// 配对请求走 Peer（免 Bearer），管理员在本地端口审批
	status, envelope = request(t, peerBase, http.MethodPost, "/api/v1/app/lan/pair-requests", "", map[string]any{
		"client_name": "other",
		"reverse":     map[string]any{"peer_id": "other-id", "name": "other", "peer_key": "reverse-secret", "urls": []string{"http://example.com"}, "library_name": "other-lib", "target_library_id": "other-lib-id"},
	})
	if status != 200 {
		t.Fatalf("pair create status=%d body=%v", status, envelope)
	}
	requestID := envelope["data"].(map[string]any)["request_id"].(string)
	status, envelope = request(t, local.URL, http.MethodGet, "/api/v1/app/lan/pair-requests", token, nil)
	if status != 200 || bytes.Contains(mustJSON(t, envelope), []byte("reverse-secret")) {
		t.Fatal("配对审批列表包含密钥或请求失败")
	}
	status, envelope = request(t, local.URL, http.MethodPost,
		"/api/v1/app/lan/pair-requests/"+requestID+"/decision", token, map[string]any{"allow": true})
	if status != 200 {
		t.Fatalf("pair decision status=%d body=%v", status, envelope)
	}
	status, envelope = request(t, peerBase, http.MethodGet, "/api/v1/app/lan/pair-requests/"+requestID, "", nil)
	if status != 200 || envelope["data"].(map[string]any)["status"] != "approved" {
		t.Fatalf("pair status=%d body=%v", status, envelope)
	}
	if !lan.Status().Web.Active {
		t.Fatal("通过配对签发第一把密钥后未恢复网站监听")
	}
	if code, _ := request(t, webBase, http.MethodGet, "/api/v1/app/info", secret, nil); code != http.StatusUnauthorized {
		t.Fatalf("原密钥在网站重启后仍可用: %d", code)
	}
	paired, ok := server.Auth.Keys.Resolve(envelope["data"].(map[string]any)["access_key"].(string))
	if !ok {
		t.Fatal("配对密钥不可用")
	}
	status, _ = request(t, local.URL, http.MethodDelete, "/api/v1/app/lan/device-keys/"+paired.ID, token, nil)
	if status != 200 {
		t.Fatalf("撤销失败: %d", status)
	}
	status, envelope = request(t, peerBase, http.MethodGet, "/api/v1/app/lan/pair-requests/"+requestID, "", nil)
	data := envelope["data"].(map[string]any)
	if status != 200 || data["status"] != "expired" || data["access_key"] != nil {
		t.Fatal("已撤销的配对不应再发放密钥")
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	return port
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func waitHTTP(t *testing.T, url string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		resp, err := http.Get(url)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == 200 {
				return
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("等待 %s 超时", url)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func TestAuthHeaderVariants(t *testing.T) {
	server, _, admin := setupAPI(t)
	local := httptest.NewServer(server.Handler())
	defer local.Close()

	status, envelope := request(t, local.URL, http.MethodPost, "/api/v1/app/lan/device-keys", admin, map[string]any{
		"label":      "smoke",
		"access_key": "smoke-key-123456",
	})
	if status != 200 {
		t.Fatalf("create key status=%d body=%v", status, envelope)
	}
	key := envelope["data"].(map[string]any)["access_key"].(string)

	cases := []struct {
		name   string
		header string
		want   int
	}{
		{"canonical", "Bearer " + key, 200},
		{"lowercase", "bearer " + key, 200},
		{"uppercase", "BEARER " + key, 200},
		{"extra spaces", "  Bearer   " + key + "  ", 200},
		{"raw token", key, 401},
		{"wrong scheme", "Token " + key, 401},
	}
	for _, tc := range cases {
		req, err := http.NewRequest(http.MethodGet, local.URL+"/api/v1/app/info", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", tc.header)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Fatalf("%s: status=%d want=%d", tc.name, resp.StatusCode, tc.want)
		}
	}

	// URL 中的密钥不能代替 Bearer。
	status, _ = request(t, local.URL, http.MethodGet, "/api/v1/app/info?token="+url.QueryEscape(key), "", nil)
	if status != http.StatusUnauthorized {
		t.Fatalf("query token status=%d", status)
	}
}

// listItems 返回总数与 id→modification_time 映射（重复入库用例核对时间用）。
func listItems(t *testing.T, base, token string) (float64, map[string]float64) {
	t.Helper()
	status, envelope := request(t, base, http.MethodPost, "/api/v1/item/list", token, map[string]any{})
	if status != 200 {
		t.Fatalf("item/list status=%d body=%v", status, envelope)
	}
	data := envelope["data"].(map[string]any)
	mtimes := map[string]float64{}
	for _, raw := range data["items"].([]any) {
		item := raw.(map[string]any)
		mtimes[item["id"].(string)] = item["modification_time"].(float64)
	}
	return data["total"].(float64), mtimes
}

func TestItemAddDuplicateHTTP(t *testing.T) {
	server, _, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	first := makePNG(t, color.RGBA{R: 10, G: 20, B: 30, A: 255})
	fields := url.Values{"folder_path": {"web"}}
	status, envelope := sendFile(t, httpServer.URL, "upload", token, "shot.png", first, fields)
	if status != 200 {
		t.Fatalf("首次入库 status=%d body=%v", status, envelope)
	}
	item := envelope["data"].(map[string]any)["item"].(map[string]any)
	id := item["id"].(string)
	if item["path"] != "web/shot.png" {
		t.Fatalf("path = %v", item["path"])
	}
	firstMtime := item["modification_time"].(float64)

	// 同一张图再收一次：不报 FILE_EXISTS，同一条素材，时间刷到最新，不产生第二个文件
	time.Sleep(20 * time.Millisecond)
	status, envelope = sendFile(t, httpServer.URL, "upload", token, "shot.png", first, fields)
	if status != 200 {
		t.Fatalf("重复入库 status=%d body=%v", status, envelope)
	}
	data := envelope["data"].(map[string]any)
	if data["already_existed"] != true || data["skipped"] != false {
		t.Fatalf("重复入库响应 = %v", data)
	}
	item = data["item"].(map[string]any)
	if item["id"] != id || item["path"] != "web/shot.png" {
		t.Fatalf("重复入库后素材 = %v", item)
	}
	if item["modification_time"].(float64) <= firstMtime {
		t.Fatalf("时间未刷新：before=%v after=%v", firstMtime, item["modification_time"])
	}
	if total, _ := listItems(t, httpServer.URL, token); total != 1 {
		t.Fatalf("同内容重复入库后 total = %v", total)
	}

	// 同名不同内容：加序号另存，不覆盖、不报错
	second := makePNG(t, color.RGBA{R: 200, G: 1, B: 1, A: 255})
	status, envelope = sendFile(t, httpServer.URL, "upload", token, "shot.png", second, fields)
	if status != 200 {
		t.Fatalf("同名不同内容入库 status=%d body=%v", status, envelope)
	}
	if path := envelope["data"].(map[string]any)["item"].(map[string]any)["path"]; path != "web/shot 2.png" {
		t.Fatalf("同名不同内容 path = %v", path)
	}
	if total, _ := listItems(t, httpServer.URL, token); total != 2 {
		t.Fatalf("同名不同内容入库后 total = %v", total)
	}

	// skip_existing：命中库内内容直接跳过，不刷新时间
	_, before := listItems(t, httpServer.URL, token)
	time.Sleep(20 * time.Millisecond)
	fields.Set("skip_existing", "true")
	status, envelope = sendFile(t, httpServer.URL, "upload", token, "shot.png", first, fields)
	if status != 200 || envelope["data"].(map[string]any)["skipped"] != true {
		t.Fatalf("skip_existing status=%d body=%v", status, envelope)
	}
	if _, after := listItems(t, httpServer.URL, token); after[id] != before[id] {
		t.Fatalf("skip_existing 不应刷新时间：before=%v after=%v", before[id], after[id])
	}

	// 无扩展名的插件图片按内容识别，重复收藏命中同一路径。
	nameless := makePNG(t, color.RGBA{R: 3, G: 4, B: 5, A: 255})
	status, envelope = sendFile(t, httpServer.URL, "upload", token, "blob", nameless, nil)
	if status != 200 {
		t.Fatalf("缺省命名入库 status=%d body=%v", status, envelope)
	}
	item = envelope["data"].(map[string]any)["item"].(map[string]any)
	if want := item["id"].(string) + ".png"; item["path"] != want {
		t.Fatalf("缺省命名 path = %v，want %v", item["path"], want)
	}
	time.Sleep(20 * time.Millisecond)
	status, envelope = sendFile(t, httpServer.URL, "upload", token, "blob", nameless, nil)
	if status != 200 || envelope["data"].(map[string]any)["already_existed"] != true {
		t.Fatalf("缺省命名重复入库 status=%d body=%v", status, envelope)
	}
	if again := envelope["data"].(map[string]any)["item"].(map[string]any); again["path"] != item["path"] {
		t.Fatalf("缺省命名重复入库 path = %v，want %v", again["path"], item["path"])
	}
}

func TestHealthInstanceOnlyOnLocalReadyListener(t *testing.T) {
	t.Setenv("HAWK_HEALTH_INSTANCE", "instance-A")
	s, lib, _ := setupAPI(t)
	for _, mode := range []ListenerMode{ModeLocal, ModePeer, ModeWeb} {
		s.Mode = mode
		w := httptest.NewRecorder()
		s.handleHealth(w, httptest.NewRequest(http.MethodGet, "/health", nil))
		want := ""
		if mode == ModeLocal {
			want = "instance-A"
		}
		if w.Code != 200 || w.Body.String() != "ok" || w.Header().Get("X-Hawk-Instance") != want {
			t.Fatalf("mode=%v: %d %v", mode, w.Code, w.Header())
		}
	}
	s.Mode = ModeLocal
	lib.Startup.Fail("not ready")
	w := httptest.NewRecorder()
	s.handleHealth(w, httptest.NewRequest(http.MethodGet, "/health", nil))
	if w.Code != 503 || w.Header().Get("X-Hawk-Instance") != "" {
		t.Fatal("failed startup reported an instance")
	}
}

func TestReindexRejectsUnrecordedRequest(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	check := func(status int, code string) {
		t.Helper()
		got, body := request(t, httpServer.URL, http.MethodPost, "/api/v1/library/reindex", token, nil)
		problem, _ := body["error"].(map[string]any)
		if got != status || body["status"] != "error" || problem["code"] != code {
			t.Fatalf("重建请求: %d %+v，期望 %d %s", got, body, status, code)
		}
	}
	// 排除首轮扫描已经在写库的情况。
	deadline := time.Now().Add(3 * time.Second)
	for lib.LastScanStats() == nil && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if lib.LastScanStats() == nil {
		t.Fatal("首轮扫描未结束")
	}
	if err := lib.DB.Close(); err != nil {
		t.Fatal(err)
	}
	check(http.StatusInternalServerError, CodeInternal)
	lib.StopBackground()
	check(http.StatusServiceUnavailable, CodeNotReady)
}
