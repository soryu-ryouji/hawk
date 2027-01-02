package api

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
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
			case r.pattern == "GET /api/v1/item/file":
				want = security{{"DaemonBearer": {}}, {"WebSession": {}}, {"PlaybackTicket": {}}}
			}
			registered[r.pattern] = want
			if r.pattern == "GET /api/v1/item/file" {
				registered["HEAD /api/v1/item/file"] = want
			}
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

func TestOpenAPIVideoContract(t *testing.T) {
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Required   []string                   `json:"required"`
				Enum       []string                   `json:"enum"`
				Properties map[string]json.RawMessage `json:"properties"`
			} `json:"schemas"`
		} `json:"components"`
		Paths map[string]map[string]struct {
			Responses map[string]json.RawMessage `json:"responses"`
		} `json:"paths"`
	}
	if err := json.Unmarshal(openapiJSON, &doc); err != nil {
		t.Fatal(err)
	}
	wantKinds := []string{"image", "video", "audio", "model", "document", "other"}
	if !reflect.DeepEqual(doc.Components.Schemas["ResourceKind"].Enum, wantKinds) {
		t.Fatalf("resource kinds = %v", doc.Components.Schemas["ResourceKind"].Enum)
	}
	for _, name := range []string{"ItemDto", "ItemSkeletonDto"} {
		schema := doc.Components.Schemas[name]
		if !slices.Contains(schema.Required, "resource_kind") || schema.Properties["media"] == nil {
			t.Errorf("%s 缺少 resource_kind/media 契约", name)
		}
	}
	for _, method := range []string{"get", "head"} {
		operation := doc.Paths["/api/v1/item/file"][method]
		for _, status := range []string{"200", "206", "403", "416"} {
			if operation.Responses[status] == nil {
				t.Errorf("%s item/file 缺少 %s", method, status)
			}
		}
	}
	if doc.Paths["/api/v1/item/playback"]["post"].Responses["200"] == nil ||
		doc.Paths["/api/v1/item/playback/{ticket}"]["delete"].Responses["200"] == nil {
		t.Fatal("playback POST/DELETE 契约缺失")
	}
}

func TestOpenAPIHealthAndUpdateOperation(t *testing.T) {
	var doc struct {
		Paths map[string]map[string]struct {
			Responses map[string]struct {
				Headers map[string]json.RawMessage
				Content map[string]struct {
					Schema struct {
						Ref string `json:"$ref"`
					}
				}
			}
		}
	}
	if err := json.Unmarshal(openapiJSON, &doc); err != nil {
		t.Fatal(err)
	}
	if _, ok := doc.Paths["/health"]["get"].Responses["200"].Headers["X-Hawk-Instance"]; !ok {
		t.Fatal("missing service instance header")
	}
	apply := doc.Paths["/api/v1/update/apply"]["post"].Responses
	status := doc.Paths["/api/v1/update/status"]["get"].Responses
	const ref = "#/components/schemas/Envelope_UpdateState"
	if _, ok := apply["409"]; !ok || apply["202"].Content["application/json"].Schema.Ref != ref || status["200"].Content["application/json"].Schema.Ref != ref {
		t.Fatal("update response contract does not match the asynchronous operation")
	}
}

func TestOpenAPIReindexAcceptance(t *testing.T) {
	var doc struct {
		Paths map[string]map[string]struct {
			Responses map[string]struct {
				Content map[string]struct {
					Schema struct {
						Ref string `json:"$ref"`
					}
				}
			}
		}
	}
	if err := json.Unmarshal(openapiJSON, &doc); err != nil {
		t.Fatal(err)
	}
	responses := doc.Paths["/api/v1/library/reindex"]["post"].Responses
	for code, ref := range map[string]string{"200": "SuccessOnly", "500": "ErrorResponse", "503": "ErrorResponse"} {
		if got := responses[code].Content["application/json"].Schema.Ref; got != "#/components/schemas/"+ref {
			t.Errorf("重建索引响应 %s 的 schema 为 %q，期望 %s", code, got, ref)
		}
	}
}
