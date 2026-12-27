package media

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDiscoverNativeHelper(t *testing.T) {
	dir := t.TempDir()
	for _, test := range []struct{ goos, name string }{{"windows", "hawk-media.exe"}, {"darwin", "hawk-media"}} {
		if tools := discoverAt(dir, test.goos); tools.Available() {
			t.Fatalf("%s discovered a missing helper: %+v", test.goos, tools)
		}
		helper := filepath.Join(dir, test.name)
		if err := os.WriteFile(helper, []byte("tool"), 0o755); err != nil {
			t.Fatal(err)
		}
		tools := discoverAt(dir, test.goos)
		if tools.Native != helper || !tools.Available() {
			t.Fatalf("%s discovery = %+v", test.goos, tools)
		}
		if err := os.Remove(helper); err != nil {
			t.Fatal(err)
		}
	}
	if tools := discoverAt(dir, "linux"); tools.Available() {
		t.Fatalf("linux discovery = %+v", tools)
	}
}

func TestMediaHelperProcess(t *testing.T) {
	if os.Getenv("HAWK_MEDIA_HELPER") != "1" {
		return
	}
	separator := 0
	for i, arg := range os.Args {
		if arg == "--" {
			separator = i + 1
			break
		}
	}
	args := os.Args[separator:]
	tool := args[0]
	args = args[1:]
	switch tool {
	case "native":
		if len(args) != 1 || args[0] != "素材 01.mp4" {
			os.Exit(6)
		}
		fmt.Println(`{"Width":1920,"Height":1080,"DurationMS":2010,"FrameWidth":2,"FrameHeight":1}`)
		_, _ = os.Stdout.Write([]byte{1, 2, 3, 0, 4, 5, 6, 0})
	case "native-large":
		fmt.Print(strings.Repeat("x", 4096))
	case "native-hang":
		time.Sleep(5 * time.Second)
	default:
		os.Exit(4)
	}
	os.Exit(0)
}

func newHelperRunner(t *testing.T, tools Tools) *Runner {
	t.Helper()
	runner := NewRunner(tools)
	runner.command = func(ctx context.Context, name string, args ...string) *exec.Cmd {
		helperArgs := []string{"-test.run=TestMediaHelperProcess", "--", name}
		helperArgs = append(helperArgs, args...)
		cmd := exec.CommandContext(ctx, os.Args[0], helperArgs...)
		cmd.Env = append(os.Environ(), "HAWK_MEDIA_HELPER=1")
		return cmd
	}
	return runner
}

func TestNativeExtract(t *testing.T) {
	runner := newHelperRunner(t, Tools{Native: "native"})
	probe, img, err := runner.Extract(context.Background(), "素材 01.mp4")
	if err != nil || probe.Width != 1920 || probe.Height != 1080 || probe.DurationMS != 2010 || img.Bounds().Dx() != 2 {
		t.Fatalf("extract = %+v, %v", probe, err)
	}
	r, g, b, a := img.At(1, 0).RGBA()
	if r != 6*257 || g != 5*257 || b != 4*257 || a != 65535 {
		t.Fatalf("RGBA = %v %v %v %v", r, g, b, a)
	}
}

func TestInvalidFrame(t *testing.T) {
	for _, data := range []string{
		"bad header\n",
		`{"Width":10,"Height":10,"FrameWidth":1,"FrameHeight":1}` + "\nabc",
		`{"Width":10,"Height":10,"FrameWidth":1025,"FrameHeight":1}` + "\n" + strings.Repeat("x", 1025*4),
		`{"Width":10,"Height":10,"FrameWidth":0,"FrameHeight":0}` + "\n",
	} {
		if _, _, err := decodeFrame([]byte(data)); err == nil {
			t.Fatalf("accepted invalid frame of %d bytes", len(data))
		}
	}
}

func TestRunnerOutputLimitAndTimeout(t *testing.T) {
	runner := newHelperRunner(t, Tools{Native: "native-large"})
	runner.OutputLimit = 32
	if _, _, err := runner.Extract(context.Background(), "large.mp4"); !errors.Is(err, ErrOutputLimit) {
		t.Fatalf("large output error = %v", err)
	}
	runner = newHelperRunner(t, Tools{Native: "native-hang"})
	runner.Timeout = 30 * time.Millisecond
	if _, _, err := runner.Extract(context.Background(), "hang.mp4"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout error = %v", err)
	}
	if _, _, err := NewRunner(Tools{}).Extract(context.Background(), "none.mp4"); !errors.Is(err, ErrToolUnavailable) {
		t.Fatalf("missing tool error = %v", err)
	}
}
