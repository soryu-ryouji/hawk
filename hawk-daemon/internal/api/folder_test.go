package api

import (
	"image/color"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// 移入回收站与清空回收站要能处理「含子目录、且子树已被监听」的文件夹：Windows 上子目录的
// 打开句柄会让父目录 rename/RemoveAll 返回 Access denied，必须先摘除监听。
func TestFolderDeleteAndClearTrashWithWatchedSubtree(t *testing.T) {
	server, lib, token := setupAPI(t)
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	albumAbs := filepath.Join(lib.Paths.Root, "album")
	subAbs := filepath.Join(albumAbs, "sub")
	if err := os.MkdirAll(subAbs, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subAbs, "a.png"), makePNG(t, color.RGBA{R: 200, A: 255}), 0o644); err != nil {
		t.Fatal(err)
	}
	// 等价启动扫描后的状态：文件夹树含子目录，均已被监听
	lib.WatchTree(albumAbs)

	status, envelope := request(t, httpServer.URL, http.MethodPost, "/api/v1/folder/delete", token, map[string]any{"path": "album"})
	if status != 200 || envelope["status"] != "success" {
		t.Fatalf("folder/delete status=%d body=%v", status, envelope)
	}
	trashed := filepath.Join(lib.Paths.TrashDir, "album", "sub", "a.png")
	if _, err := os.Stat(trashed); err != nil {
		t.Fatalf("回收站中缺少移入的文件: %v", err)
	}
	if _, err := os.Stat(albumAbs); !os.IsNotExist(err) {
		t.Fatalf("原目录仍然存在: %v", err)
	}

	status, envelope = request(t, httpServer.URL, http.MethodPost, "/api/v1/trash/clear", token, nil)
	if status != 200 || envelope["status"] != "success" {
		t.Fatalf("trash/clear status=%d body=%v", status, envelope)
	}
	entries, err := os.ReadDir(lib.Paths.TrashDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("清空回收站后仍有残留: %v", entries)
	}
}
