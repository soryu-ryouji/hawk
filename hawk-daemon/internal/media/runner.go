package media

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"os/exec"
	"strings"
	"time"
)

var (
	ErrToolUnavailable = errors.New("视频处理工具不可用")
	ErrOutputLimit     = errors.New("媒体工具输出超过限制")
)

const (
	defaultTimeout     = 45 * time.Second
	defaultOutputLimit = (4 << 20) + 4096 // 1024 × 1024 BGRA 和元数据
	stderrLimit        = 64 << 10
)

// 一次提取元数据和封面。
type Processor interface {
	Available() bool
	Extract(ctx context.Context, input string) (ProbeResult, image.Image, error)
}

// Runner 直接执行工具，不经过 shell。
type Runner struct {
	Tools       Tools
	Timeout     time.Duration
	OutputLimit int
	command     func(context.Context, string, ...string) *exec.Cmd
}

func NewRunner(tools Tools) *Runner {
	return &Runner{Tools: tools, Timeout: defaultTimeout, OutputLimit: defaultOutputLimit, command: mediaCommand}
}

func (r *Runner) Available() bool { return r.Tools.Available() }

// ProbeResult 是视频流、音频流与显示旋转的归一化结果。
type ProbeResult struct {
	DurationMS int64
	VideoCodec string
	AudioCodec string
	HasAudio   bool
	Width      int
	Height     int
	Rotation   int
}

func (r *Runner) Extract(ctx context.Context, input string) (ProbeResult, image.Image, error) {
	if !r.Available() {
		return ProbeResult{}, nil, ErrToolUnavailable
	}
	stdout, stderr, err := r.run(ctx, r.Tools.Native, input)
	if err != nil {
		return ProbeResult{}, nil, fmt.Errorf("hawk-media: %w%s", err, formatStderr(stderr))
	}
	return decodeFrame(stdout)
}

func (r *Runner) run(ctx context.Context, tool string, args ...string) ([]byte, []byte, error) {
	timeout := r.Timeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	limit := r.OutputLimit
	if limit <= 0 {
		limit = defaultOutputLimit
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := r.command(ctx, tool, args...)
	stdout := &cappedBuffer{limit: limit}
	stderr := &cappedBuffer{limit: stderrLimit}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	if stdout.overflow || stderr.overflow {
		return stdout.Bytes(), stderr.Bytes(), ErrOutputLimit
	}
	if ctx.Err() != nil {
		return stdout.Bytes(), stderr.Bytes(), ctx.Err()
	}
	return stdout.Bytes(), stderr.Bytes(), err
}

type cappedBuffer struct {
	buf      bytes.Buffer
	limit    int
	overflow bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	original := len(p)
	remaining := b.limit - b.buf.Len()
	if remaining < 0 {
		remaining = 0
	}
	if len(p) > remaining {
		b.overflow = true
		p = p[:remaining]
	}
	_, _ = b.buf.Write(p)
	return original, nil
}

func (b *cappedBuffer) Bytes() []byte { return b.buf.Bytes() }

func formatStderr(stderr []byte) string {
	if text := strings.TrimSpace(string(stderr)); text != "" {
		return ": " + text
	}
	return ""
}
