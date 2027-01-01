package main

import (
	"context"
	"errors"
	"flag"
	"net"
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
