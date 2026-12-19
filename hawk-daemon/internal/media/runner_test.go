package media

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestDiscoverPriority(t *testing.T) {
	dir := t.TempDir()
	envProbe := filepath.Join(dir, "env-probe")
	envFFmpeg := filepath.Join(dir, "env-ffmpeg")
	for _, path := range []string{envProbe, envFFmpeg} {
		if err := os.WriteFile(path, []byte("tool"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HAWK_FFPROBE", envProbe)
	t.Setenv("HAWK_FFMPEG", envFFmpeg)
	tools := discoverAt(dir, func(string) (string, error) { return "", errors.New("not found") })
	if tools.FFprobe != envProbe || tools.FFmpeg != envFFmpeg || !tools.Available() {
		t.Fatalf("environment discovery = %+v", tools)
	}

	t.Setenv("HAWK_FFPROBE", "")
	t.Setenv("HAWK_FFMPEG", "")
	probeName, ffmpegName := "ffprobe", "ffmpeg"
	if runtime.GOOS == "windows" {
		probeName += ".exe"
		ffmpegName += ".exe"
	}
	adjacentProbe := filepath.Join(dir, probeName)
	adjacentFFmpeg := filepath.Join(dir, ffmpegName)
	for _, path := range []string{adjacentProbe, adjacentFFmpeg} {
		if err := os.WriteFile(path, []byte("tool"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	tools = discoverAt(dir, func(string) (string, error) { return "", errors.New("not found") })
	if tools.FFprobe != adjacentProbe || tools.FFmpeg != adjacentFFmpeg {
		t.Fatalf("adjacent discovery = %+v", tools)
	}

	if err := os.Remove(adjacentProbe); err != nil {
		t.Fatal(err)
	}
	pathProbe := filepath.Join(dir, "path-probe")
	if err := os.WriteFile(pathProbe, []byte("tool"), 0o755); err != nil {
		t.Fatal(err)
	}
	tools = discoverAt(dir, func(name string) (string, error) {
		if name == "ffprobe" {
			return pathProbe, nil
		}
		return "", errors.New("not found")
	})
	if tools.FFprobe != pathProbe || tools.FFmpeg != adjacentFFmpeg {
		t.Fatalf("PATH discovery = %+v", tools)
	}

	t.Setenv("HAWK_FFPROBE", filepath.Join(dir, "missing"))
	tools = discoverAt(dir, func(string) (string, error) { return pathProbe, nil })
	if tools.FFprobe != "" {
		t.Fatal("invalid explicit environment override should not silently fall through")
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
	case "probe-rotate":
		fmt.Print(`{"streams":[{"codec_type":"video","codec_name":"h264","width":1920,"height":1080,"side_data_list":[{"rotation":-90}]},{"codec_type":"audio","codec_name":"aac"}],"format":{"duration":"12.3456"}}`)
	case "probe-large":
		fmt.Print(strings.Repeat("x", 4096))
	case "probe-hang", "ffmpeg-hang":
		time.Sleep(5 * time.Second)
	case "ffmpeg":
		if len(args) == 0 {
			os.Exit(2)
		}
		if err := os.WriteFile(args[len(args)-1], []byte(strings.Join(args, "\n")), 0o600); err != nil {
			os.Exit(3)
		}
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

func TestRunnerProbeRotationAndPosterArguments(t *testing.T) {
	runner := newHelperRunner(t, Tools{FFprobe: "probe-rotate", FFmpeg: "ffmpeg"})
	input := "video;not-a-shell.mp4"
	probe, err := runner.Probe(context.Background(), input)
	if err != nil {
		t.Fatal(err)
	}
	if probe.DurationMS != 12346 || probe.VideoCodec != "h264" || probe.AudioCodec != "aac" || !probe.HasAudio ||
		probe.Width != 1080 || probe.Height != 1920 || probe.Rotation != 270 {
		t.Fatalf("probe = %+v", probe)
	}
	output := filepath.Join(t.TempDir(), "poster.webp")
	if err := runner.Poster(context.Background(), input, output, time.Second); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	args := string(data)
	for _, expected := range []string{"-ss\n1.000", "-i\n" + input, "-vf\nscale=", "2048", "-c:v\nlibwebp", "-update\n1"} {
		if !strings.Contains(args, expected) {
			t.Fatalf("poster args missing %q:\n%s", expected, args)
		}
	}
	if strings.Contains(args, "-noautorotate") {
		t.Fatalf("poster disables rotation: %s", args)
	}
}

func TestRunnerOutputLimitAndTimeout(t *testing.T) {
	runner := newHelperRunner(t, Tools{FFprobe: "probe-large"})
	runner.OutputLimit = 32
	if _, err := runner.Probe(context.Background(), "large.mp4"); !errors.Is(err, ErrOutputLimit) {
		t.Fatalf("large output error = %v", err)
	}
	runner = newHelperRunner(t, Tools{FFprobe: "probe-hang"})
	runner.Timeout = 30 * time.Millisecond
	if _, err := runner.Probe(context.Background(), "hang.mp4"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout error = %v", err)
	}
	if _, err := NewRunner(Tools{}).Probe(context.Background(), "none.mp4"); !errors.Is(err, ErrToolUnavailable) {
		t.Fatalf("missing tool error = %v", err)
	}
}
