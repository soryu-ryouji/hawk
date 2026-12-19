package api

import (
	"reflect"
	"testing"
)

func TestParseTailscalePeerIPv4s(t *testing.T) {
	data := []byte(`{
		"Self": {"TailscaleIPs": ["100.64.0.2", "fd7a:115c:a1e0::2"]},
		"Peer": {
			"node-a": {"TailscaleIPs": ["100.64.0.5", "fd7a:115c:a1e0::5"]},
			"node-b": {"TailscaleIPs": ["100.64.0.5", "100.64.0.3", "not-an-ip"]},
			"node-c": {"TailscaleIPs": []},
			"node-d": {}
		}
	}`)
	got := parseTailscalePeerIPv4s(data)
	want := []string{"100.64.0.3", "100.64.0.5"}
	if len(got) != len(want) {
		t.Fatalf("得到 %v，期望 %v", got, want)
	}
	for i := range want {
		if got[i].String() != want[i] {
			t.Fatalf("第 %d 项为 %s，期望 %s", i, got[i], want[i])
		}
	}
}

func TestParseTailscalePeerIPv4sIgnoresInvalidStatus(t *testing.T) {
	for _, data := range []string{"", "not json", `{"Peer": null}`, `{"Peer": {"a": null}}`} {
		if got := parseTailscalePeerIPv4s([]byte(data)); len(got) != 0 {
			t.Fatalf("%q 应返回空，实际 %v", data, got)
		}
	}
}

func TestParseTailscalePeerIPv4sDeduplicates(t *testing.T) {
	data := []byte(`{"Peer":{"a":{"TailscaleIPs":["100.64.0.5"]},"b":{"TailscaleIPs":["100.64.0.5"]}}}`)
	got := parseTailscalePeerIPv4s(data)
	if !reflect.DeepEqual([]string{got[0].String()}, []string{"100.64.0.5"}) || len(got) != 1 {
		t.Fatalf("应去重为单个地址，实际 %v", got)
	}
}
