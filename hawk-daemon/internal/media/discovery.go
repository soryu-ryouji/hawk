// Package media 通过独立进程读取视频信息并提取海报。
package media

import (
	"os"
	"path/filepath"
	"runtime"
)

// Tools 是一次工具定位的结果；空字符串表示对应工具不可用。
type Tools struct {
	Native string
}

func (t Tools) Available() bool { return t.Native != "" }

// Windows 和 macOS 只使用同目录的系统解码助手，不搜索 PATH。
func Discover() Tools {
	executable, err := os.Executable()
	if err != nil {
		return Tools{}
	}
	return discoverAt(filepath.Dir(executable), runtime.GOOS)
}

func discoverAt(daemonDir, goos string) Tools {
	name := ""
	switch goos {
	case "windows":
		name = "hawk-media.exe"
	case "darwin":
		name = "hawk-media"
	default:
		return Tools{}
	}
	helper := filepath.Join(daemonDir, name)
	if regularFile(helper) {
		return Tools{Native: helper}
	}
	return Tools{}
}

func regularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}
