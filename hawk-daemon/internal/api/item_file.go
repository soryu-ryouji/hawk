package api

import (
	"mime"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

const (
	// 媒体内容按 hash 寻址且不可变，但只允许凭证持有者的私有缓存复用。
	privateMediaCacheControl = "private, max-age=31536000, immutable"
	// 同一浏览器缓存可能保存多个连接/会话/解锁票据的响应，按认证与解锁请求头区分缓存键。
	mediaCacheVary = "Authorization, Cookie, X-Hawk-Unlock"
)

func (s *Server) handleItemThumbnail(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "缺少 id")
		return
	}
	size, err := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("size")))
	if err != nil || size == 0 {
		size = 1024
	}
	if size != 512 && size != 1024 {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "size 仅支持 512/1024")
		return
	}
	if !s.itemVisible(r, id) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	path, ok := s.Lib.ThumbnailFile(id, size)
	if !ok {
		http.NotFound(w, r)
		return
	}
	serveFile(w, r, path, "image/webp")
}

func (s *Server) handleItemFile(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "缺少 id")
		return
	}
	var requestedPath *string
	if r.URL.Query().Has("path") {
		value := r.URL.Query().Get("path")
		requestedPath = &value
	}
	loc, ok := s.Lib.Index.FindLocation(id, requestedPath, nil)
	if !ok {
		http.NotFound(w, r)
		return
	}
	_, categories, tags, ok := s.Lib.Index.LockProjection(id)
	if !ok || !s.lockGuard(r).EntryVisible(loc.Path, categories, tags) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	abs, ok := s.Lib.Paths.ToAbsolute(loc.Path)
	if !ok {
		http.NotFound(w, r)
		return
	}
	contentType := library.FileMIMEType(loc.Path)
	if contentType == "" {
		contentType = mime.TypeByExtension("." + library.ExtOf(abs))
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	serveFile(w, r, abs, contentType)
}

func (s *Server) handleCreatePlayback(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID   string `json:"id"`
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	body.ID = strings.TrimSpace(body.ID)
	if body.ID == "" || strings.TrimSpace(body.Path) == "" {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "缺少 id 或 path")
		return
	}
	loc, ok := s.Lib.Index.FindLocation(body.ID, &body.Path, nil)
	if !ok {
		writeError(w, http.StatusNotFound, CodeItemNotFound, "item 位置不存在")
		return
	}
	_, categories, tags, ok := s.Lib.Index.LockProjection(body.ID)
	if !ok || !s.lockGuard(r).EntryVisible(loc.Path, categories, tags) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	ticket, expiresAt, ok := s.Auth.CreatePlayback(accessFrom(r), body.ID, loc.Path)
	if !ok {
		writeError(w, http.StatusForbidden, CodeReadOnly, "当前主体不能创建播放会话")
		return
	}
	query := url.Values{"id": {body.ID}, "path": {loc.Path}, "playback": {ticket}}
	if tickets := s.unlockTickets(r); len(tickets) > 0 {
		query.Set("unlock", strings.Join(tickets, ","))
	}
	writeOK(w, map[string]any{
		"url":        (&url.URL{Path: "item/file", RawQuery: query.Encode()}).String(),
		"expires_at": expiresAt.UnixMilli(),
	})
}

func (s *Server) handleDeletePlayback(w http.ResponseWriter, r *http.Request) {
	ticket := r.PathValue("ticket")
	if ticket == "" {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "缺少 playback ticket")
		return
	}
	if !s.Auth.DeletePlayback(ticket, accessFrom(r)) {
		writeError(w, http.StatusNotFound, CodePlaybackNotFound, "播放会话不存在或不属于当前主体")
		return
	}
	writeSuccess(w)
}

func (s *Server) handleRefreshThumbnail(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID string `json:"id"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if _, ok := s.Lib.Index.GetDTO(body.ID); !ok {
		writeError(w, http.StatusBadRequest, CodeItemNotFound, "item 不存在")
		return
	}
	if !s.itemVisible(r, body.ID) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	s.Lib.RefreshThumbnail(body.ID)
	writeSuccess(w)
}

func serveFile(w http.ResponseWriter, r *http.Request, path, contentType string) {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	f, err := library.OpenSource(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	w.Header().Set("Cache-Control", privateMediaCacheControl)
	w.Header().Set("Vary", mediaCacheVary)
	if contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	http.ServeContent(errorNoStoreWriter{ResponseWriter: w}, r, info.Name(), info.ModTime(), f)
}

type errorNoStoreWriter struct{ http.ResponseWriter }

func (w errorNoStoreWriter) WriteHeader(status int) {
	if status >= http.StatusBadRequest {
		w.Header().Set("Cache-Control", "no-store")
	}
	w.ResponseWriter.WriteHeader(status)
}
