// Package media 封装 ffprobe/ffmpeg 子进程与视频探测、海报生成。
package media

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// Tools 是一次工具定位的结果；空字符串表示对应工具不可用。
type Tools struct {
	FFprobe string
	FFmpeg  string
}

func (t Tools) Available() bool { return t.FFprobe != "" && t.FFmpeg != "" }

// Discover 按环境变量、daemon 同目录、PATH 的顺序定位工具。
func Discover() Tools {
	executable, _ := os.Executable()
	return discoverAt(filepath.Dir(executable), exec.LookPath)
}

func discoverAt(daemonDir string, lookPath func(string) (string, error)) Tools {
	return Tools{
		FFprobe: locateTool("HAWK_FFPROBE", "ffprobe", daemonDir, lookPath),
		FFmpeg:  locateTool("HAWK_FFMPEG", "ffmpeg", daemonDir, lookPath),
	}
}

func locateTool(envName, baseName, daemonDir string, lookPath func(string) (string, error)) string {
	if configured := strings.TrimSpace(os.Getenv(envName)); configured != "" {
		if regularFile(configured) {
			return configured
		}
		return ""
	}
	name := baseName
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	adjacent := filepath.Join(daemonDir, name)
	if regularFile(adjacent) {
		return adjacent
	}
	resolved, err := lookPath(baseName)
	if err == nil && regularFile(resolved) {
		return resolved
	}
	return ""
}

func regularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}
