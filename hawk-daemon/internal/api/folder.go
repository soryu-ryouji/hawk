package api

import (
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

type folderNode struct {
	Path             string       `json:"path"`
	Name             string       `json:"name"`
	Children         []folderNode `json:"children"`
	ModificationTime int64        `json:"modification_time"`
	Count            int          `json:"count"`
}

func (s *Server) handleFolderList(w http.ResponseWriter, r *http.Request) {
	writeOK(w, s.folderTree(r, s.Lib.Paths.Root))
}

func (s *Server) folderTree(r *http.Request, abs string) folderNode {
	guard := s.lockGuard(r)
	rel, _ := s.Lib.Paths.ToRelative(abs)
	return s.buildFolderNode(abs, rel, s.Lib.Index.DirectFolderCounts(guard), guard)
}

func (s *Server) buildFolderNode(abs, rel string, counts map[string]int, guard library.LockGuard) folderNode {
	node := folderNode{Path: rel, Name: filepath.Base(abs), Children: []folderNode{}}
	// 保留解锁和移入入口，不读取锁内目录或暴露其更新时间。
	if guard.FolderViewLocked(rel) {
		return node
	}
	if info, err := os.Stat(abs); err == nil {
		node.ModificationTime = library.UnixMillis(info.ModTime())
	}
	node.Count = counts[rel]
	entries, err := os.ReadDir(abs)
	if err != nil {
		return node
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		childName := entry.Name()
		if rel == "" && childName == library.HawkDirName {
			continue
		}
		childRel := childName
		if rel != "" {
			childRel = rel + "/" + childName
		}
		if library.IsHidden(childRel) || s.Lib.Config.IsIgnored(childRel) {
			continue
		}
		child := s.buildFolderNode(filepath.Join(abs, childName), childRel, counts, guard)
		node.Count += child.Count
		node.Children = append(node.Children, child)
	}
	sort.Slice(node.Children, func(i, j int) bool {
		return strings.ToLower(node.Children[i].Name) < strings.ToLower(node.Children[j].Name)
	})
	return node
}

func (s *Server) handleFolderCreate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name       string `json:"name"`
		ParentPath string `json:"parent_path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if !library.IsValidName(body.Name) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法文件夹名称")
		return
	}
	parentRel := strings.TrimSpace(body.ParentPath)
	if s.lockGuard(r).FolderWriteLocked(parentRel, false) {
		writeError(w, http.StatusForbidden, CodeLocked, "请先解锁目标文件夹")
		return
	}
	parentAbs, ok := s.resolveExistingDir(w, parentRel)
	if !ok {
		return
	}
	targetAbs := filepath.Join(parentAbs, body.Name)
	if info, err := os.Stat(targetAbs); err == nil && info.IsDir() {
		writeError(w, http.StatusBadRequest, CodeFileExists, "文件夹已存在")
		return
	}
	s.Lib.SuppressPrefix(targetAbs, 2*time.Second)
	if err := os.Mkdir(targetAbs, 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, "创建目录失败: "+err.Error())
		return
	}
	s.Lib.PublishFolderChanged()
	// 新建目录没有已索引的位置，无需扫描全库计数。
	rel, _ := s.Lib.Paths.ToRelative(targetAbs)
	writeOK(w, s.buildFolderNode(targetAbs, rel, nil, s.lockGuard(r)))
}

func (s *Server) resolveExistingDir(w http.ResponseWriter, rel string) (string, bool) {
	if rel == "" {
		return s.Lib.Paths.Root, true
	}
	if !library.IsValidLibraryPath(rel) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法文件夹路径")
		return "", false
	}
	abs, ok := s.Lib.Paths.ToAbsolute(rel)
	if !ok {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法文件夹路径")
		return "", false
	}
	if info, err := os.Stat(abs); err != nil || !info.IsDir() {
		writeError(w, http.StatusBadRequest, CodeFolderNotFound, "文件夹不存在")
		return "", false
	}
	return abs, true
}

func (s *Server) handleFolderUpdate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path       string  `json:"path"`
		Name       *string `json:"name"`
		ParentPath *string `json:"parent_path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if !library.IsValidLibraryPath(body.Path) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法文件夹路径")
		return
	}
	guard := s.lockGuard(r)
	if guard.FolderWriteLocked(body.Path, true) {
		writeError(w, http.StatusForbidden, CodeLocked, "请先解锁文件夹及其子目录")
		return
	}
	dirAbs, _ := s.Lib.Paths.ToAbsolute(body.Path)
	if info, err := os.Stat(dirAbs); err != nil || !info.IsDir() {
		writeError(w, http.StatusBadRequest, CodeFolderNotFound, "文件夹不存在")
		return
	}
	newName := filepath.Base(dirAbs)
	if body.Name != nil {
		newName = strings.TrimSpace(*body.Name)
	}
	if !library.IsValidName(newName) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法文件夹名称")
		return
	}
	newParentRel := library.DirOf(body.Path)
	if body.ParentPath != nil {
		newParentRel = strings.TrimSpace(*body.ParentPath)
	}
	if guard.FolderWriteLocked(newParentRel, false) {
		writeError(w, http.StatusForbidden, CodeLocked, "请先解锁目标文件夹")
		return
	}
	newParentAbs, ok := s.resolveExistingDir(w, newParentRel)
	if !ok {
		return
	}
	targetRel := newName
	if newParentRel != "" {
		targetRel = newParentRel + "/" + newName
	}
	if targetRel == body.Path {
		writeOK(w, s.folderTree(r, dirAbs))
		return
	}
	if strings.HasPrefix(targetRel, body.Path+"/") {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "不能移动到自身子目录")
		return
	}
	targetAbs := filepath.Join(newParentAbs, newName)
	if _, err := os.Stat(targetAbs); err == nil {
		writeError(w, http.StatusBadRequest, CodeFileExists, "目标文件夹已存在")
		return
	}
	s.Lib.SuppressPrefix(dirAbs, 3*time.Second)
	s.Lib.SuppressPrefix(targetAbs, 3*time.Second)
	if err := s.Lib.MoveDir(dirAbs, targetAbs); err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, "移动目录失败: "+err.Error())
		return
	}
	s.Lib.DirMove(dirAbs, targetAbs)
	writeOK(w, s.folderTree(r, targetAbs))
}

func (s *Server) handleFolderDelete(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if !library.IsValidLibraryPath(body.Path) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法文件夹路径")
		return
	}
	if s.lockGuard(r).FolderWriteLocked(body.Path, true) {
		writeError(w, http.StatusForbidden, CodeLocked, "请先解锁文件夹及其子目录")
		return
	}
	dirAbs, ok := s.Lib.Paths.ToAbsolute(body.Path)
	if !ok {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法文件夹路径")
		return
	}
	if info, err := os.Stat(dirAbs); err != nil || !info.IsDir() {
		s.Lib.DeletePrefix(body.Path)
		writeSuccess(w)
		return
	}
	trashAbs := s.Lib.FindFreeTrashPath(body.Path, true)
	library.EnsureParentDir(trashAbs)
	s.Lib.SuppressPrefix(dirAbs, 3*time.Second)
	s.Lib.SuppressPrefix(trashAbs, 3*time.Second)
	if err := s.Lib.MoveDir(dirAbs, trashAbs); err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, "移入回收站失败: "+err.Error())
		return
	}
	s.Lib.DirMove(dirAbs, trashAbs)
	writeSuccess(w)
}

func (s *Server) handleFolderRestore(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if !library.IsValidLibraryPath(body.Path) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法文件夹路径")
		return
	}
	guard := s.lockGuard(r)
	if guard.FolderWriteLocked(library.LibraryToTrashPath(body.Path), true) || guard.FolderWriteLocked(body.Path, false) {
		writeError(w, http.StatusForbidden, CodeLocked, "请先解锁要恢复的文件夹和目标目录")
		return
	}
	trashAbs := filepath.Join(s.Lib.Paths.TrashDir, filepath.FromSlash(body.Path))
	if info, err := os.Stat(trashAbs); err != nil || !info.IsDir() {
		writeError(w, http.StatusBadRequest, CodeFolderNotFound, "回收站中没有该文件夹")
		return
	}
	targetAbs, _ := s.Lib.Paths.ToAbsolute(body.Path)
	if _, err := os.Stat(targetAbs); err == nil {
		writeError(w, http.StatusBadRequest, CodeFileExists, "原路径已被占用")
		return
	}
	library.EnsureParentDir(targetAbs)
	s.Lib.SuppressPrefix(trashAbs, 3*time.Second)
	s.Lib.SuppressPrefix(targetAbs, 3*time.Second)
	if err := s.Lib.MoveDir(trashAbs, targetAbs); err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, "恢复目录失败: "+err.Error())
		return
	}
	s.Lib.DirMove(trashAbs, targetAbs)
	writeSuccess(w)
}
