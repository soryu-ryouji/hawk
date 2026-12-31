package library

import (
	"crypto/rand"
	"errors"
	"fmt"
	"image"
	"io"
	"os"
	"path/filepath"
	"time"
)

// UploadExtension 仅用于无扩展名的上传。图片替换仍须通过图像解码器校验。
func UploadExtension(src io.ReadSeeker) string {
	if ext := ImageExtension(src); ext != "" {
		return ext
	}
	if isMP4Video(src) {
		return "mp4"
	}
	return ""
}

// ImageExtension 只探测图像头，复用缩略图模块注册的解码器。
func ImageExtension(src io.Reader) string {
	_, format, err := image.DecodeConfig(src)
	if err != nil || !isImageExtension(format) {
		return ""
	}
	if format == "jpeg" {
		return "jpg"
	}
	return format
}

// ImportFile 以排他创建保留新路径，并发导入同名文件也不会覆盖已有内容。
func (l *Library) ImportFile(src io.ReadSeeker, hash, target string, mtime time.Time) (*UpsertResult, error) {
	root, err := os.OpenRoot(l.Paths.Root)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	folder := DirOf(target)
	if folder != "" {
		if err := root.MkdirAll(folder, 0o755); err != nil {
			return nil, err
		}
	}
	for n := 1; n <= 9999; n++ {
		rel := target
		if n > 1 {
			rel = NormalizeFilePath(folder, fmt.Sprintf("%s %d", NameOf(target), n), ExtOf(target))
			if !l.Config.IsFileIncluded(rel) {
				continue
			}
		}
		abs := filepath.Join(l.Paths.Root, rel)
		dst, err := root.OpenFile(rel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if errors.Is(err, os.ErrExist) {
			if n == 1 && sameContent(root, rel, hash) {
				now := time.Now()
				if err := root.Chtimes(rel, now, now); err != nil {
					return nil, err
				}
				return l.upsertFile(abs, hash, false, "import.upsert")
			}
			continue
		}
		if err != nil {
			return nil, err
		}
		l.SuppressPath(abs, 2*time.Second)
		if err := copyAndClose(dst, src, mtime); err != nil {
			_ = root.Remove(rel)
			return nil, err
		}
		if !mtime.IsZero() {
			_ = root.Chtimes(rel, mtime, mtime)
		}
		return l.upsertFile(abs, hash, false, "import.upsert")
	}
	return nil, os.ErrExist
}

func sameContent(root *os.Root, rel, hash string) bool {
	existing, err := root.Open(rel)
	if err != nil {
		return false
	}
	defer existing.Close()
	actual, err := HashReader(existing)
	return err == nil && actual == hash
}

func copyAndClose(dst *os.File, src io.ReadSeeker, sourceMtime time.Time) (err error) {
	defer func() { err = errors.Join(err, dst.Close()) }()
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return err
	}
	n, err := io.Copy(dst, src)
	if err != nil {
		return err
	}
	// 本机路径导入的源文件在计算哈希后仍可能被其他程序改写。
	if local, ok := src.(*os.File); ok && !sourceMtime.IsZero() {
		info, err := local.Stat()
		if err != nil {
			return err
		}
		if !info.ModTime().Equal(sourceMtime) || info.Size() != n {
			return errors.New("源文件在导入过程中发生变化")
		}
	}
	return nil
}

// ReplaceFile 在同目录写完临时文件再替换，复制失败时原文件保持不变。
func (l *Library) ReplaceFile(src io.ReadSeeker, hash, rel string) (*UpsertResult, error) {
	root, err := os.OpenRoot(l.Paths.Root)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	info, err := root.Stat(rel)
	if err != nil {
		return nil, err
	}
	tmp := filepath.Join(filepath.Dir(rel), ".hawk-"+rand.Text()+".tmp")
	dst, err := root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, info.Mode().Perm())
	if err != nil {
		return nil, err
	}
	defer root.Remove(tmp)
	if err := copyAndClose(dst, src, time.Time{}); err != nil {
		return nil, err
	}
	if err := root.Chtimes(tmp, info.ModTime(), info.ModTime()); err != nil {
		return nil, err
	}
	abs := filepath.Join(l.Paths.Root, rel)
	l.SuppressPath(abs, 2*time.Second)
	if err := root.Rename(tmp, rel); err != nil {
		return nil, err
	}
	return l.upsertFile(abs, hash, false, "import.replace")
}
