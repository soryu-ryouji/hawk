package api

import (
	"errors"
	"net/http"
	"os"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func (s *Server) handleTrashClear(w http.ResponseWriter, r *http.Request) {
	if err := s.Lib.ClearTrash(s.unlockTickets(r)); errors.Is(err, library.ErrTrashLocked) {
		writeError(w, http.StatusForbidden, CodeLocked, err.Error())
		return
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
		return
	}
	// 索引先清，物理删除在后：先删文件会让 watcher 删除事件抢跑，导致元数据/缓存泄漏。
	// 删除前摘除回收站整棵子树的监听：Windows 上子目录句柄会让 RemoveAll 返回 Access denied。
	s.Lib.UnwatchTree(s.Lib.Paths.TrashDir)
	if err := os.RemoveAll(s.Lib.Paths.TrashDir); err != nil {
		s.Lib.WatchTree(s.Lib.Paths.TrashDir)
		writeError(w, http.StatusInternalServerError, CodeInternal, "清空回收站失败: "+err.Error())
		return
	}
	_ = os.MkdirAll(s.Lib.Paths.TrashDir, 0o755)
	s.Lib.WatchTree(s.Lib.Paths.TrashDir)
	writeSuccess(w)
}
