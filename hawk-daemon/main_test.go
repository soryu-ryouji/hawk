package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestPortConflictDoesNotOpenLibrary(t *testing.T) {
	// 在测试子进程执行真实入口，验证 Electron 依赖的退出码和错误文本。
	if args := flag.Args(); len(args) > 0 && args[0] == "hawk-test-daemon" {
		os.Args = args
		main()
		return
	}
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	port := strconv.Itoa(busy.Addr().(*net.TCPAddr).Port)
	base := t.TempDir()
	root := filepath.Join(base, "lib")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestPortConflictDoesNotOpenLibrary$", "--", "hawk-test-daemon",
		"local", root, "--port", port, "--identity-dir", filepath.Join(base, "identity"), "--cache-parent", filepath.Join(base, "cache"))
	cmd.Env = append(os.Environ(), "HAWK_ADMIN_TOKEN=test-only")
	output, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 4 || !strings.Contains(string(output), "PORT_IN_USE "+port) {
		t.Fatalf("端口冲突退出不符合约定: %v, %s", err, output)
	}
	for _, dir := range []string{filepath.Join(root, ".hawk"), filepath.Join(base, "cache"), filepath.Join(base, "identity")} {
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Errorf("端口冲突不应初始化 %s: %v", dir, err)
		}
	}
}

func TestDesktopPipeShutdown(t *testing.T) {
	if args := flag.Args(); len(args) > 0 && args[0] == "desktop-test-daemon" {
		os.Args = args
		main()
		return
	}
	base := t.TempDir()
	root := filepath.Join(base, "lib")
	if err := os.MkdirAll(filepath.Join(root, ".hawk"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".hawk", "config.toml"), []byte("[web]\nenabled=false\npeer_enabled=false\n"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDesktopPipeShutdown$", "--", "desktop-test-daemon", "local", root, "--port", "0", "--cache-parent", filepath.Join(base, "cache"), "--identity-dir", filepath.Join(base, "identity"), "--exit-on-stdin-close")
	cmd.Env = append(os.Environ(), "HAWK_ADMIN_TOKEN=test-only")
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			cancel()
			_ = cmd.Wait()
		}
	}()
	scanner := bufio.NewScanner(output)
	var addr string
	for scanner.Scan() {
		if _, rest, ok := strings.Cut(scanner.Text(), "http://127.0.0.1:"); ok {
			addr = "127.0.0.1:" + strings.Fields(rest)[0]
			break
		}
	}
	if addr == "" {
		t.Fatalf("进程未启动监听: %v", scanner.Err())
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+addr+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer test-only")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	reader := bufio.NewReader(resp.Body)
	if line, err := reader.ReadString('\n'); err != nil || line != ": connected\n" {
		t.Fatalf("SSE 未就绪: %q %v", line, err)
	}
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(io.Discard, reader); err != nil {
		t.Fatalf("SSE 没有正常结束: %v", err)
	}
	for scanner.Scan() {
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("关闭管道后 daemon 退出异常: %v", err)
	}
	probe, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("端口未释放: %v", err)
	}
	_ = probe.Close()
}
