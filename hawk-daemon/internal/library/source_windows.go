package library

import (
	"os"

	"golang.org/x/sys/windows"
)

// OpenSource 允许读图、计算哈希期间移动原文件。os.Open 在 Windows 上默认不共享删除权限，
// 会让同时发生的拖动、重命名或移入回收站失败。已打开的句柄仍指向原内容。
func OpenSource(path string) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return os.NewFile(uintptr(h), path), nil
}
