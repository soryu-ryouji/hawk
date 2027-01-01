package api

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/auth"
	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func TestLANListenerStopsOnlyItsEventStreams(t *testing.T) {
	local, lib, _ := setupAPI(t)
	key, err := local.Auth.Keys.Create(auth.KeyRequest{Label: "test"})
	if err != nil {
		t.Fatal(err)
	}
	lan := NewLANSupervisor(local)
	t.Cleanup(lan.Close)
	cfg := library.WebSettings{Enabled: true, PeerEnabled: true, Port: freePort(t), PeerPort: freePort(t)}
	apply := func() {
		t.Helper()
		if _, err := lib.Config.UpdateWeb(cfg); err != nil {
			t.Fatal(err)
		}
		lan.Rebind()
	}
	apply()
	status := lan.Status()
	if !status.Web.Active || !status.Peer.Active {
		t.Fatalf("监听未启动: %+v", status)
	}
	stream := func(port int) io.ReadCloser {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/api/v1/events", port), nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+key.Secret)
		client := &http.Client{Timeout: 10 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("订阅 SSE: %s", resp.Status)
		}
		return resp.Body
	}
	web := stream(status.Web.Port)
	peer := stream(status.Peer.Port)
	if got := lib.Bus.SubscriberCount(); got != 2 {
		t.Fatalf("订阅数=%d，预期 2", got)
	}
	cfg.Enabled = false
	apply()
	lib.Bus.Publish("after.web.stop", "test")
	if got := lib.Bus.SubscriberCount(); got != 1 {
		t.Errorf("停用网站后仍有 %d 个订阅，预期只保留 Peer", got)
	}
	// 先确认未停用的 Peer 实际收到事件，再触发全局关闭，避免与事件排队竞态。
	reader := bufio.NewReader(peer)
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("停用网站误断开 Peer: %v", err)
		}
		if line == "event: after.web.stop\n" {
			break
		}
	}
	lan.Close()
	lib.Bus.Publish("after.lan.close", "test")
	if got := lib.Bus.SubscriberCount(); got != 0 {
		t.Errorf("关闭 LAN 后仍有 %d 个订阅", got)
	}
	if got := lan.Status(); got.Web.Active || got.Peer.Active {
		t.Errorf("关闭 LAN 后仍显示监听中: %+v", got)
	}
	webData, webErr := io.ReadAll(web)
	peerData, peerErr := io.ReadAll(reader)
	if webErr != nil || !strings.Contains(string(webData), ": connected") || strings.Contains(string(webData), "after.web.stop") || strings.Contains(string(webData), "after.lan.close") {
		t.Errorf("网站在停用时没有正常结束 SSE: %v: %s", webErr, webData)
	}
	if peerErr != nil || strings.Contains(string(peerData), "after.lan.close") {
		t.Errorf("Peer SSE 未独立启停: %v: %s", peerErr, peerData)
	}
}

func TestLANRebindKeepsUnchangedFallbackPort(t *testing.T) {
	local, lib, _ := setupAPI(t)
	lan := NewLANSupervisor(local)
	defer lan.Close()
	busy, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	cfg := library.WebSettings{Port: freePort(t), PeerEnabled: true, PeerPort: busy.Addr().(*net.TCPAddr).Port}
	if _, err := lib.Config.UpdateWeb(cfg); err != nil {
		t.Fatal(err)
	}
	lan.Rebind()
	old := lan.peerServer
	if old == nil || lan.Status().Peer.Port == cfg.PeerPort {
		t.Fatalf("应使用备用直连端口: %+v", lan.Status())
	}
	lan.Rebind()
	if lan.peerServer != old {
		t.Fatal("配置未变，已成功绑定的备用端口不应重启")
	}
}

func prepareLANPortSwap(t *testing.T) (*LANSupervisor, library.WebSettings) {
	t.Helper()
	local, lib, _ := setupAPI(t)
	if _, err := local.Auth.Keys.Create(auth.KeyRequest{Label: "test"}); err != nil {
		t.Fatal(err)
	}
	lan := NewLANSupervisor(local)
	t.Cleanup(lan.Close)
	cfg := library.WebSettings{Enabled: true, PeerEnabled: true, Port: freePort(t), PeerPort: freePort(t)}
	if _, err := lib.Config.UpdateWeb(cfg); err != nil {
		t.Fatal(err)
	}
	lan.Rebind()
	before := lan.Status()
	if !before.Peer.Active || !before.Web.Active {
		t.Fatal(before)
	}
	cfg.Port, cfg.PeerPort = before.Peer.Port, before.Web.Port
	if _, err := lib.Config.UpdateWeb(cfg); err != nil {
		t.Fatal(err)
	}
	return lan, cfg
}

func TestLANSwapsPreferredPorts(t *testing.T) {
	lan, cfg := prepareLANPortSwap(t)
	lan.Rebind()
	if got := lan.Status(); got.Web.Port != cfg.Port || got.Peer.Port != cfg.PeerPort {
		t.Fatalf("交换端口失败，期望网站 %d 直连 %d，实际 %+v", cfg.Port, cfg.PeerPort, got)
	}
}

func TestLANCloseRacingRebindReleasesPorts(t *testing.T) {
	lan, cfg := prepareLANPortSwap(t)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for _, op := range []func(){lan.Close, lan.Rebind, lan.Close, lan.Rebind} {
		wg.Go(func() { <-start; op() })
	}
	close(start)
	wg.Wait()
	lan.Rebind()
	if got := lan.Status(); got.Web.Active || got.Peer.Active {
		t.Fatalf("关闭后重绑重新开启监听：%+v", got)
	}
	for _, port := range []int{cfg.Port, cfg.PeerPort} {
		conn, err := net.Listen("tcp", fmt.Sprintf("0.0.0.0:%d", port))
		if err != nil {
			t.Errorf("关闭后原端口 %d 仍被占用: %v", port, err)
			continue
		}
		_ = conn.Close()
	}
}
