// Package media 通过独立进程读取视频信息并提取海报。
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
	Native  string
	FFprobe string
	FFmpeg  string
}

func (t Tools) Available() bool { return t.Native != "" || (t.FFprobe != "" && t.FFmpeg != "") }

// Windows 默认只使用同目录的系统解码助手，不启动 PATH 里碰巧存在的工具。
func Discover() Tools {
	executable, err := os.Executable()
	if err != nil {
		return Tools{}
	}
	dir := filepath.Dir(executable)
	if runtime.GOOS == "windows" {
		if regularFile(os.Getenv("HAWK_FFMPEG")) && regularFile(os.Getenv("HAWK_FFPROBE")) {
			return discoverAt(dir, exec.LookPath)
		}
		helper := filepath.Join(dir, "hawk-media.exe")
		if regularFile(helper) {
			return Tools{Native: helper}
		}
		return Tools{}
	}
	return discoverAt(dir, exec.LookPath)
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
