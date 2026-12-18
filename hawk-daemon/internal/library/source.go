//go:build !windows

package library

import "os"

// OpenSource 打开素材供只读访问，不妨碍同时移动该位置。
func OpenSource(path string) (*os.File, error) {
	return os.Open(path)
}
