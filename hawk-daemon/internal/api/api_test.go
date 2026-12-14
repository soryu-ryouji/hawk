package api

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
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

func TestItemLifecycleHTTP(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	data := makePNG(t, color.RGBA{R: 200, G: 20, B: 20, A: 255})
	payload := map[string]any{
		"img_base64": base64.StdEncoding.EncodeToString(data),
		"name":       "sample",
		"tags":       []string{"red"},
		"categories": []string{"test"},
	}
	status, envelope := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, payload)
	if status != 200 || envelope["status"] != "success" {
		t.Fatalf("add status=%d body=%v", status, envelope)
	}
	item := envelope["data"].(map[string]any)["item"].(map[string]any)
	id := item["id"].(string)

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
		resp, err := http.Get(fmt.Sprintf("%s/api/v1/item/thumbnail?id=%s&size=512&token=%s", httpServer.URL, id, token))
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
	if lib.Index.Count() != 1 {
		t.Fatalf("count after restore = %d", lib.Index.Count())
	}
}

func TestItemBatchMoveConflictResponse(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	add := func(folder string, c color.Color) string {
		t.Helper()
		payload := map[string]any{
			"img_base64":  base64.StdEncoding.EncodeToString(makePNG(t, c)),
			"name":        "same",
			"folder_path": folder,
		}
		status, envelope := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, payload)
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

	// 管理面列表返回完整明文，供设置面板随时展示二维码/复制。
	status, envelope = request(t, local.URL, http.MethodGet, "/api/v1/app/lan", token, nil)
	if status != 200 {
		t.Fatalf("lan settings status=%d body=%v", status, envelope)
	}
	keys := envelope["data"].(map[string]any)["keys"].([]any)
	if len(keys) != 1 || keys[0].(map[string]any)["access_key"] != secret {
		t.Fatalf("密钥列表应返回完整明文: %v", keys)
	}

	lan.Start()
	defer lan.Close()

	webPort := freePort(t)
	peerPort := freePort(t)
	status, envelope = request(t, local.URL, http.MethodPut, "/api/v1/app/lan", token, map[string]any{
		"enabled":   true,
		"port":      webPort,
		"peer_port": peerPort,
	})
	if status != 200 {
		t.Fatalf("lan put status=%d body=%v", status, envelope)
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

	// 配对请求走 Peer（免 Bearer），管理员在本地端口审批
	status, envelope = request(t, peerBase, http.MethodPost, "/api/v1/app/lan/pair-requests", "", map[string]any{
		"client_name": "other",
	})
	if status != 200 {
		t.Fatalf("pair create status=%d body=%v", status, envelope)
	}
	requestID := envelope["data"].(map[string]any)["request_id"].(string)
	status, envelope = request(t, local.URL, http.MethodPost,
		"/api/v1/app/lan/pair-requests/"+requestID+"/decision", token, map[string]any{"allow": true})
	if status != 200 {
		t.Fatalf("pair decision status=%d body=%v", status, envelope)
	}
	status, envelope = request(t, peerBase, http.MethodGet, "/api/v1/app/lan/pair-requests/"+requestID, "", nil)
	if status != 200 || envelope["data"].(map[string]any)["status"] != "approved" {
		t.Fatalf("pair status=%d body=%v", status, envelope)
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

	// 查询参数 token 同样去除首尾空白。
	resp, err := http.Get(local.URL + "/api/v1/app/info?token=" + url.QueryEscape("  "+key+"  "))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("query token status=%d", resp.StatusCode)
	}
}

func TestAppConnectionTargetHTTP(t *testing.T) {
	server, _, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	status, envelope := request(t, httpServer.URL, http.MethodGet, "/api/v1/app/connection", token, nil)
	if status != 200 || envelope["status"] != "success" {
		t.Fatalf("connection status=%d body=%v", status, envelope)
	}
	data := envelope["data"].(map[string]any)
	if data["mode"] != "local" || data["role"] != "admin" {
		t.Fatalf("default connection = %v", data)
	}

	// app 推送局域网目标
	body := map[string]any{
		"mode":       "lan",
		"api_base":   "http://192.168.1.10:27375/",
		"credential": "hk_test_key",
		"label":      "书房（设计库）",
	}
	status, envelope = request(t, httpServer.URL, http.MethodPut, "/api/v1/app/connection", token, body)
	if status != 200 {
		t.Fatalf("put status=%d body=%v", status, envelope)
	}
	data = envelope["data"].(map[string]any)
	if data["mode"] != "lan" || data["api_base"] != "http://192.168.1.10:27375" || data["credential"] != "hk_test_key" || data["label"] != body["label"] {
		t.Fatalf("lan connection = %v", data)
	}
	if _, ok := data["role"]; ok {
		t.Fatalf("lan connection 不应带 role: %v", data)
	}
	// 插件的取值路径：GET 回读同一目标
	status, envelope = request(t, httpServer.URL, http.MethodGet, "/api/v1/app/connection", token, nil)
	if status != 200 || envelope["data"].(map[string]any)["credential"] != "hk_test_key" {
		t.Fatalf("get after put status=%d body=%v", status, envelope)
	}

	// 切回本地库：目标清空
	status, envelope = request(t, httpServer.URL, http.MethodPut, "/api/v1/app/connection", token, map[string]any{"mode": "local"})
	if status != 200 || envelope["data"].(map[string]any)["mode"] != "local" {
		t.Fatalf("reset status=%d body=%v", status, envelope)
	}
	if server.currentTarget() != nil {
		t.Fatalf("target 未清空")
	}

	// 校验：空 credential / 非法地址 / 未知 mode
	for _, bad := range []map[string]any{
		{"mode": "lan", "api_base": "http://192.168.1.10:27375", "credential": ""},
		{"mode": "lan", "api_base": "192.168.1.10:27375", "credential": "hk_key"},
		{"mode": "remote", "api_base": "http://192.168.1.10:27375", "credential": "hk_key"},
	} {
		status, envelope = request(t, httpServer.URL, http.MethodPut, "/api/v1/app/connection", token, bad)
		if status != http.StatusBadRequest || envelope["status"] != "error" {
			t.Fatalf("bad body %v => status=%d body=%v", bad, status, envelope)
		}
	}
	if server.currentTarget() != nil {
		t.Fatalf("非法推送不应改变目标")
	}

	// 插件用的是集成 token：可读目标，不可写
	integration := server.Auth.CreateIntegrationToken()
	status, envelope = request(t, httpServer.URL, http.MethodGet, "/api/v1/app/connection", integration, nil)
	if status != 200 || envelope["data"].(map[string]any)["mode"] != "local" {
		t.Fatalf("integration get status=%d body=%v", status, envelope)
	}
	status, _ = request(t, httpServer.URL, http.MethodPut, "/api/v1/app/connection", integration, body)
	if status != http.StatusForbidden {
		t.Fatalf("integration put status=%d", status)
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

	first := map[string]any{
		"img_base64":  base64.StdEncoding.EncodeToString(makePNG(t, color.RGBA{R: 10, G: 20, B: 30, A: 255})),
		"name":        "shot",
		"folder_path": "web",
	}
	status, envelope := request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, first)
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
	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, first)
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
	second := map[string]any{
		"img_base64":  base64.StdEncoding.EncodeToString(makePNG(t, color.RGBA{R: 200, G: 1, B: 1, A: 255})),
		"name":        "shot",
		"folder_path": "web",
	}
	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, second)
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
	skipBody := map[string]any{
		"img_base64":    first["img_base64"],
		"name":          "shot",
		"folder_path":   "web",
		"skip_existing": true,
	}
	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, skipBody)
	if status != 200 || envelope["data"].(map[string]any)["skipped"] != true {
		t.Fatalf("skip_existing status=%d body=%v", status, envelope)
	}
	if _, after := listItems(t, httpServer.URL, token); after[id] != before[id] {
		t.Fatalf("skip_existing 不应刷新时间：before=%v after=%v", before[id], after[id])
	}

	// base64 未给 name：以内容哈希命名，同一张图重复收藏稳定命中同一路径
	nameless := map[string]any{
		"img_base64": base64.StdEncoding.EncodeToString(makePNG(t, color.RGBA{R: 3, G: 4, B: 5, A: 255})),
	}
	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, nameless)
	if status != 200 {
		t.Fatalf("缺省命名入库 status=%d body=%v", status, envelope)
	}
	item = envelope["data"].(map[string]any)["item"].(map[string]any)
	if want := item["id"].(string) + ".png"; item["path"] != want {
		t.Fatalf("缺省命名 path = %v，want %v", item["path"], want)
	}
	time.Sleep(20 * time.Millisecond)
	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/item/add", token, nameless)
	if status != 200 || envelope["data"].(map[string]any)["already_existed"] != true {
		t.Fatalf("缺省命名重复入库 status=%d body=%v", status, envelope)
	}
	if again := envelope["data"].(map[string]any)["item"].(map[string]any); again["path"] != item["path"] {
		t.Fatalf("缺省命名重复入库 path = %v，want %v", again["path"], item["path"])
	}
}
