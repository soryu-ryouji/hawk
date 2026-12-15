package api

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func TestEmbeddedOpenAPIMatchesRepository(t *testing.T) {
	file, err := os.ReadFile("../../openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	var repo, embedded any
	if err := json.Unmarshal(file, &repo); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(openapiJSON, &embedded); err != nil {
		t.Fatal(err)
	}
	a, _ := json.Marshal(repo)
	b, _ := json.Marshal(embedded)
	if string(a) != string(b) {
		t.Fatal("internal/api/openapi.json 与 hawk-daemon/openapi.json 不同步")
	}
}

func TestOpenAPIConnectionPaths(t *testing.T) {
	var doc struct {
		Paths map[string]any `json:"paths"`
	}
	if err := json.Unmarshal(openapiJSON, &doc); err != nil {
		t.Fatal(err)
	}
	for path := range doc.Paths {
		for _, prefix := range []string{"/api/v1/remote", "/api/v1/rendezvous", "/api/v1/app/connection", "/api/v1/app/admin-token"} {
			if len(path) >= len(prefix) && path[:len(prefix)] == prefix {
				t.Fatalf("纯局域网契约不应包含 %s", path)
			}
		}
	}
	for _, required := range []string{
		"/integration/v1/status",
		"/integration/v1/folders",
		"/integration/v1/items",
	} {
		if _, ok := doc.Paths[required]; !ok {
			t.Fatalf("契约缺少 %s", required)
		}
	}
}

// 双向比对方法、路径模板与认证边界。插件端点由 Electron 注册。
func TestOpenAPIDaemonRoutes(t *testing.T) {
	type security []map[string][]string
	var doc struct {
		Security security
		Paths    map[string]map[string]json.RawMessage
	}
	if err := json.Unmarshal(openapiJSON, &doc); err != nil {
		t.Fatal(err)
	}
	standard := security{{"DaemonBearer": {}}, {"WebSession": {}}}
	if !reflect.DeepEqual(doc.Security, standard) {
		t.Fatalf("默认认证策略与 daemon 不匹配: %v", doc.Security)
	}
	operations := map[string]security{}
	for path, methods := range doc.Paths {
		if strings.HasPrefix(path, "/integration/v1/") {
			continue
		}
		for method, raw := range methods {
			switch method {
			case "get", "post", "put", "delete", "patch", "head", "options", "trace":
			default:
				continue
			}
			var op struct{ Security security }
			if err := json.Unmarshal(raw, &op); err != nil {
				t.Fatal(err)
			}
			if op.Security == nil {
				op.Security = doc.Security
			}
			operations[strings.ToUpper(method)+" "+path] = op.Security
		}
	}

	registered := map[string]security{"GET /health": {}}
	for _, mode := range []ListenerMode{ModeLocal, ModeWeb, ModePeer} {
		server := &Server{Mode: mode}
		for _, r := range server.apiRoutes() {
			want := standard
			switch {
			case r.capability == public:
				want = security{}
			case r.capability == library.CapManage:
				want = security{{"LocalAdmin": {}}}
			case r.pattern == "GET /api/v1/ai/status" || r.pattern == "POST /api/v1/ai/search":
				want = security{{"DaemonBearer": {}}}
			case r.pattern == "DELETE /api/v1/app/session":
				want = security{{"WebSession": {}}}
			}
			registered[r.pattern] = want
			if !reflect.DeepEqual(operations[r.pattern], want) {
				t.Errorf("OpenAPI 缺少 %s 或认证不匹配: got %v want %v", r.pattern, operations[r.pattern], want)
			}
		}
	}
	if !reflect.DeepEqual(operations["GET /health"], security{}) {
		t.Error("OpenAPI 需声明 GET /health 免认证")
	}
	for pattern := range operations {
		if _, ok := registered[pattern]; !ok {
			t.Errorf("daemon 未注册 %s", pattern)
		}
	}
}
