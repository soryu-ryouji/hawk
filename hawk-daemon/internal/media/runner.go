package media

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"math"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"golang.org/x/image/bmp"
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

// 一次提取元数据和封面。仅补图时，known 提供已保存的元数据。
type Processor interface {
	Available() bool
	Extract(ctx context.Context, input string, known *ProbeResult) (ProbeResult, image.Image, error)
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

type probeDocument struct {
	Streams []struct {
		CodecType string            `json:"codec_type"`
		CodecName string            `json:"codec_name"`
		Width     int               `json:"width"`
		Height    int               `json:"height"`
		Duration  string            `json:"duration"`
		Tags      map[string]string `json:"tags"`
		SideData  []struct {
			Rotation float64 `json:"rotation"`
		} `json:"side_data_list"`
		Disposition struct {
			AttachedPic int `json:"attached_pic"`
		} `json:"disposition"`
	} `json:"streams"`
	Format struct {
		Duration string `json:"duration"`
	} `json:"format"`
}

func (r *Runner) Probe(ctx context.Context, input string) (ProbeResult, error) {
	if r.Tools.FFprobe == "" {
		return ProbeResult{}, ErrToolUnavailable
	}
	stdout, stderr, err := r.run(ctx, r.Tools.FFprobe,
		"-v", "error", "-show_format", "-show_streams", "-of", "json", "-i", input)
	if err != nil {
		return ProbeResult{}, fmt.Errorf("ffprobe: %w%s", err, formatStderr(stderr))
	}
	var doc probeDocument
	if err := json.Unmarshal(stdout, &doc); err != nil {
		return ProbeResult{}, fmt.Errorf("ffprobe JSON: %w", err)
	}
	var result ProbeResult
	result.DurationMS = durationMillis(doc.Format.Duration)
	for _, stream := range doc.Streams {
		switch stream.CodecType {
		case "video":
			if result.VideoCodec != "" || stream.Disposition.AttachedPic != 0 {
				continue
			}
			result.VideoCodec = stream.CodecName
			result.Width, result.Height = stream.Width, stream.Height
			if result.DurationMS == 0 {
				result.DurationMS = durationMillis(stream.Duration)
			}
			for _, sideData := range stream.SideData {
				result.Rotation = normalizeRotation(int(math.Round(sideData.Rotation)))
			}
			if rotate, err := strconv.Atoi(stream.Tags["rotate"]); err == nil && result.Rotation == 0 {
				result.Rotation = normalizeRotation(rotate)
			}
		case "audio":
			if !result.HasAudio {
				result.HasAudio = true
				result.AudioCodec = stream.CodecName
			}
		}
	}
	if result.VideoCodec == "" || result.Width <= 0 || result.Height <= 0 {
		return ProbeResult{}, errors.New("ffprobe: 没有可显示的视频流")
	}
	if result.Rotation == 90 || result.Rotation == 270 {
		result.Width, result.Height = result.Height, result.Width
	}
	return result, nil
}

func durationMillis(raw string) int64 {
	seconds, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds <= 0 {
		return 0
	}
	return int64(math.Round(seconds * 1000))
}

func normalizeRotation(rotation int) int {
	rotation %= 360
	if rotation < 0 {
		rotation += 360
	}
	return rotation
}

func (r *Runner) Extract(ctx context.Context, input string, known *ProbeResult) (ProbeResult, image.Image, error) {
	if !r.Available() {
		return ProbeResult{}, nil, ErrToolUnavailable
	}
	if r.Tools.Native != "" {
		stdout, stderr, err := r.run(ctx, r.Tools.Native, input)
		if err != nil {
			return ProbeResult{}, nil, fmt.Errorf("hawk-media: %w%s", err, formatStderr(stderr))
		}
		return decodeFrame(stdout)
	}
	if known == nil {
		result, err := r.Probe(ctx, input)
		if err != nil {
			return ProbeResult{}, nil, err
		}
		known = &result
	}
	seek := "0"
	if known.DurationMS > 1000 {
		seek = "1"
	}
	// 用无损像素交给同一套 WebP 编码和缓存逻辑，避免二次有损编码。
	stdout, stderr, err := r.run(ctx, r.Tools.FFmpeg,
		"-nostdin", "-v", "error", "-ss", seek,
		"-i", input, "-frames:v", "1", "-an",
		"-vf", "scale=w='if(gt(iw,ih),min(iw,1024),-2)':h='if(gt(iw,ih),-2,min(ih,1024))'",
		"-pix_fmt", "bgr24", "-c:v", "bmp", "-f", "image2pipe", "pipe:1")
	if err != nil {
		return *known, nil, fmt.Errorf("ffmpeg: %w%s", err, formatStderr(stderr))
	}
	img, err := bmp.Decode(bytes.NewReader(stdout))
	return *known, img, err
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
