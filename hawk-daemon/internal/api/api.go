// Package api 是 hawk-daemon 的 HTTP 层：路由、鉴权、统一信封与 SSE。
package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/auth"
	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

// ListenerMode 是监听器类型：本地环回、局域网 Web、局域网直连。
type ListenerMode int

const (
	ModeLocal ListenerMode = iota
	ModeWeb
	ModePeer
)

func (m ListenerMode) Channel() library.Channel {
	switch m {
	case ModeWeb:
		return library.ChannelLanWeb
	case ModePeer:
		return library.ChannelLanPeer
	default:
		return library.ChannelLoopback
	}
}

// 错误码（客户端按 code 分支）。
const (
	CodeInvalidParam      = "INVALID_PARAM"
	CodeItemNotFound      = "ITEM_NOT_FOUND"
	CodeKeyNotFound       = "KEY_NOT_FOUND"
	CodeFolderNotFound    = "FOLDER_NOT_FOUND"
	CodeFileExists        = "FILE_EXISTS"
	CodeUnsupportedFormat = "UNSUPPORTED_FORMAT"
	CodeCategoryNotFound  = "CATEGORY_NOT_FOUND"
	CodeCategoryExists    = "CATEGORY_EXISTS"
	CodeTagNotFound       = "TAG_NOT_FOUND"
	CodeInternal          = "INTERNAL"
	CodeReadOnly          = "READ_ONLY"
	CodeUnauthorized      = "UNAUTHORIZED"
	CodeNotReady          = "NOT_READY"
	CodeLocked            = "LOCKED"
	CodeThrottled         = "THROTTLED"
	CodeLockNotFound      = "LOCK_NOT_FOUND"
	CodeOldPasswordNeeded = "OLD_PASSWORD_REQUIRED"
	CodePlaybackNotFound  = "PLAYBACK_NOT_FOUND"
)

type apiError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type envelope struct {
	Status string    `json:"status"`
	Data   any       `json:"data,omitempty"`
	Error  *apiError `json:"error,omitempty"`
}

// Server 承载 HTTP 路由与共享状态。
type Server struct {
	Lib      *library.Library
	Auth     *auth.Service
	Mode     ListenerMode
	WebDist  string
	LAN      *LANSupervisor
	AI       *AIProvider
	updateMu sync.Mutex
	updateOp *updateOperation
}

func NewServer(lib *library.Library, svc *auth.Service, mode ListenerMode, webDist string) *Server {
	return &Server{Lib: lib, Auth: svc, Mode: mode, WebDist: webDist}
}

// HTTPServer 为每个监听器单独管理请求上下文。Shutdown 本身不会取消活跃的 SSE 请求。
func (s *Server) HTTPServer() *http.Server {
	ctx, cancel := context.WithCancel(context.Background())
	server := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return ctx },
	}
	server.RegisterOnShutdown(cancel)
	return server
}

type contextKey int

const accessContextKey contextKey = 1

func withAccess(r *http.Request, access auth.AccessContext) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), accessContextKey, access))
}

func accessFrom(r *http.Request) auth.AccessContext {
	access, _ := r.Context().Value(accessContextKey).(auth.AccessContext)
	return access
}

func (s *Server) recover(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if value := recover(); value != nil {
				writeError(w, http.StatusInternalServerError, CodeInternal, fmt.Sprintf("internal error: %v", value))
			}
		}()
		next.ServeHTTP(w, r)
	})
}

const maxRequestBytes = 256 << 20

// 仅流式入库不限制文件大小，表单元数据仍由 fileForm 单独限额。
func isItemUpload(r *http.Request) bool {
	return r.Method == http.MethodPost && r.URL.Path == itemUploadPath
}

func (s *Server) bodyLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Body != nil && !isItemUpload(r) {
			r.Body = http.MaxBytesReader(w, r.Body, maxRequestBytes)
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "*")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) readyGate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.Lib.Startup.IsReady() {
			writeError(w, http.StatusServiceUnavailable, CodeNotReady, "initial index is still building")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) authorize(capability library.Capability, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		access, ok := s.resolveAccess(r)
		if !ok && r.URL.Path == "/api/v1/item/file" && !hasDirectCredential(r) {
			access, ok = s.resolvePlaybackAccess(r)
		}
		if !ok {
			writeError(w, http.StatusUnauthorized, CodeUnauthorized, "missing or invalid token")
			return
		}
		if err := access.Require(capability); err != nil {
			writeError(w, http.StatusForbidden, CodeReadOnly, err.Error())
			return
		}
		if access.Principal == auth.PrincipalWebSession && !cookieWriteAllowed(r) {
			writeError(w, http.StatusForbidden, CodeReadOnly, "Cookie 写请求缺少合法 Origin 或 X-Hawk-Client")
			return
		}
		if s.Mode == ModePeer && access.KeyID != "" && s.LAN != nil {
			s.LAN.RecordPeerActivity(access.KeyID)
		}
		next.ServeHTTP(w, withAccess(r, access))
	})
}

func hasDirectCredential(r *http.Request) bool {
	if len(r.Header.Values("Authorization")) != 0 {
		return true
	}
	_, err := r.Cookie(sessionCookieName)
	return err == nil
}

func (s *Server) resolvePlaybackAccess(r *http.Request) (auth.AccessContext, bool) {
	tickets := r.URL.Query()["playback"]
	if len(tickets) != 1 || tickets[0] == "" {
		return auth.AccessContext{}, false
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	var path *string
	if r.URL.Query().Has("path") {
		value := r.URL.Query().Get("path")
		path = &value
	}
	loc, ok := s.Lib.Index.FindLocation(id, path, nil)
	if !ok {
		return auth.AccessContext{}, false
	}
	return s.Auth.ResolvePlayback(tickets[0], id, loc.Path, s.Mode.Channel())
}

// cookieWriteAllowed：只用 Cookie 认证的写请求必须带同源 Origin 与自定义头，
// 防止同网段网页用表单/图片发起 CSRF 写请求。
func cookieWriteAllowed(r *http.Request) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions {
		return true
	}
	if r.Header.Get("X-Hawk-Client") != "web" {
		return false
	}
	origin := r.Header.Get("Origin")
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return origin == scheme+"://"+r.Host
}

func (s *Server) resolveAccess(r *http.Request) (auth.AccessContext, bool) {
	// 指定 Authorization 时只检查该凭证，不允许失败后借用浏览器自动附带的 Cookie。
	if headers := r.Header.Values("Authorization"); len(headers) != 0 {
		token, ok := bearerToken(headers[0])
		if !ok || len(headers) != 1 {
			return auth.AccessContext{}, false
		}
		return s.Auth.ResolveCredential(token, s.Mode.Channel())
	}
	if s.Mode == ModeWeb {
		if cookie, err := r.Cookie(sessionCookieName); err == nil {
			return s.Auth.ResolveWebSession(cookie.Value)
		}
	}
	return auth.AccessContext{}, false
}

// bearerToken 解析 Authorization；按 RFC 允许 scheme 大小写与多余空白。
func bearerToken(header string) (string, bool) {
	parts := strings.Fields(header)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return "", false
	}
	return parts[1], true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeOK(w http.ResponseWriter, data any) {
	writeJSON(w, http.StatusOK, envelope{Status: "success", Data: data})
}

func writeSuccess(w http.ResponseWriter) {
	writeJSON(w, http.StatusOK, envelope{Status: "success"})
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, status, envelope{Status: "error", Error: &apiError{Code: code, Message: message}})
}

func decodeJSON(r *http.Request, dest any) error {
	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(dest); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return fmt.Errorf("请求体超过 256MB")
		}
		return fmt.Errorf("请求体解析失败: %w", err)
	}
	return nil
}

func nowMillis() int64 { return time.Now().UnixMilli() }
