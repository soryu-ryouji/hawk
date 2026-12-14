package library

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFailedCopyPreservesLibrary(t *testing.T) {
	lib := openTestLibrary(t)
	src, err := os.CreateTemp(t.TempDir(), "source-*")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := src.WriteString("changed"); err != nil {
		t.Fatal(err)
	}
	const name = "target.png"
	target := filepath.Join(lib.Paths.Root, name)
	if _, err := lib.ImportFile(src, "old", name, time.Unix(1, 0)); err == nil {
		t.Fatal("导入过程中源文件变化，应拒绝按旧哈希入库")
	}
	if _, err := os.Stat(target); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected target after failed import: %v", err)
	}
	if err := os.WriteFile(target, []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := src.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.ReplaceFile(src, "new", name); err == nil {
		t.Fatal("源流读取失败应终止替换")
	}
	data, err := os.ReadFile(target)
	if err != nil || string(data) != "original" {
		t.Fatalf("original changed: %q, %v", data, err)
	}
	if temps, err := filepath.Glob(filepath.Join(lib.Paths.Root, ".hawk-*.tmp")); err != nil || len(temps) != 0 {
		t.Fatalf("temporary files: %v, %v", temps, err)
	}
}
