package api

import (
	"net/http"
	"os"
	"runtime"
	"strings"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/auth"
	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

const daemonVersion = "0.1.0"

type lanInfo struct {
	Active     bool   `json:"active"`
	Port       *int   `json:"port,omitempty"`
	Error      string `json:"error,omitempty"`
	PeerActive bool   `json:"peer_active"`
	PeerPort   *int   `json:"peer_port,omitempty"`
	PeerError  string `json:"peer_error,omitempty"`
}

type appInfo struct {
	Version    string  `json:"version"`
	Platform   string  `json:"platform"`
	ExecPath   string  `json:"exec_path"`
	Role       string  `json:"role"`
	Channel    string  `json:"channel"`
	HasLibrary bool    `json:"has_library"`
	Lan        lanInfo `json:"lan"`
}

func (s *Server) handleAppInfo(w http.ResponseWriter, r *http.Request) {
	access := accessFrom(r)
	execPath, _ := os.Executable()
	info := appInfo{
		Version:    daemonVersion,
		Platform:   platformName(),
		ExecPath:   execPath,
		Role:       string(access.Role),
		Channel:    string(access.Channel),
		HasLibrary: true,
		Lan:        s.lanInfo(),
	}
	writeOK(w, info)
}

func (s *Server) lanInfo() lanInfo {
	if s.LAN == nil {
		return lanInfo{Active: false, PeerActive: false}
	}
	status := s.LAN.Status()
	info := lanInfo{
		Active:     status.Web.Active,
		PeerActive: status.Peer.Active,
	}
	if status.Web.Active {
		port := status.Web.Port
		info.Port = &port
	}
	if status.Web.Error != "" {
		info.Error = status.Web.Error
	}
	if status.Peer.Active {
		port := status.Peer.Port
		info.PeerPort = &port
	}
	if status.Peer.Error != "" {
		info.PeerError = status.Peer.Error
	}
	return info
}

func platformName() string {
	switch runtime.GOOS {
	case "windows":
		return "windows"
	case "darwin":
		return "macos"
	default:
		return "linux"
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if !s.Lib.Startup.IsReady() {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	// 服务监督器为每次拉起生成独立实例标识。本机探活不得把其他 daemon 的 200 当成新进程就绪。
	if s.Mode == ModeLocal {
		if instance := os.Getenv("HAWK_HEALTH_INSTANCE"); instance != "" {
			w.Header().Set("X-Hawk-Instance", instance)
		}
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("ok"))
}

func (s *Server) handleStartup(w http.ResponseWriter, r *http.Request) {
	status, phase, message, processed, total := s.Lib.Startup.Snapshot()
	payload := map[string]any{"status": status}
	if status == "starting" {
		payload["phase"] = phase
		payload["processed"] = processed
		payload["total"] = total
	}
	if status == "error" {
		payload["message"] = message
	}
	writeOK(w, payload)
}

type taskBacklog struct {
	Pending         int                          `json:"pending"`
	Active          int                          `json:"active"`
	ActiveResources []library.TaskActiveResource `json:"active_resources"`
}

type indexBacklog struct {
	Pending   int    `json:"pending"`
	Active    int    `json:"active"`
	Phase     string `json:"phase,omitempty"`
	Processed int    `json:"processed,omitempty"`
	Total     int    `json:"total,omitempty"`
}

type scanStatsInfo struct {
	StartedUnixMS int64 `json:"started_unix_ms"`
	DurationMS    int64 `json:"duration_ms"`
	Files         int   `json:"files"`
	DirtyDirs     int   `json:"dirty_dirs"`
	Applied       int   `json:"applied"`
}

type taskStatus struct {
	Thumbnail        taskBacklog    `json:"thumbnail"`
	Index            indexBacklog   `json:"index"`
	LastScan         *scanStatsInfo `json:"last_scan"`
	QueueOverflow    bool           `json:"queue_overflow"`
	SSESubscribers   int            `json:"sse_subscribers"`
	SSEQueueCapacity int            `json:"sse_queue_capacity"`
	SSEQueueDepth    int            `json:"sse_queue_depth"`
	SSECoalesced     uint64         `json:"sse_coalesced"`
	SSEDropped       uint64         `json:"sse_dropped"`
	SSERecoveries    uint64         `json:"sse_recoveries"`
	SSELagged        uint64         `json:"sse_lagged"`
	ConfigError      string         `json:"config_error,omitempty"`
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	thumb := s.Lib.ThumbnailStats()
	index := s.Lib.IndexStats()
	sse := s.Lib.Bus.Metrics()
	status := taskStatus{
		Thumbnail: taskBacklog{
			Pending:         thumb.Pending,
			Active:          thumb.Active,
			ActiveResources: s.visibleTaskResources(s.lockGuard(r), thumb.ActiveResources),
		},
		Index: indexBacklog{
			Pending: index.Pending, Active: index.Active, Phase: index.Phase, Processed: index.Processed, Total: index.Total,
		},
		QueueOverflow:    s.Lib.QueueOverflowed(),
		SSESubscribers:   sse.Subscribers,
		SSEQueueCapacity: sse.QueueCapacity,
		SSEQueueDepth:    sse.QueueDepth,
		SSECoalesced:     sse.Coalesced,
		SSEDropped:       sse.Dropped,
		SSERecoveries:    sse.Recoveries,
		SSELagged:        sse.Lagged,
		ConfigError:      s.Lib.Config.Error(),
	}
	if stats := s.Lib.LastScanStats(); stats != nil {
		status.LastScan = &scanStatsInfo{
			StartedUnixMS: stats.StartedUnixMS,
			DurationMS:    stats.DurationMS,
			Files:         stats.Files,
			DirtyDirs:     stats.DirtyDirs,
			Applied:       stats.Applied,
		}
	}
	writeOK(w, status)
}

const sessionCookieName = "hawk_session"

func setSessionCookie(w http.ResponseWriter, token string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		MaxAge:   maxAge,
	})
}

func (s *Server) handleAppSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AccessKey string `json:"access_key"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	key, ok := s.Auth.Keys.Resolve(strings.TrimSpace(body.AccessKey))
	if !ok {
		writeError(w, http.StatusUnauthorized, CodeUnauthorized, "访问密钥无效")
		return
	}
	if previous, err := r.Cookie(sessionCookieName); err == nil {
		s.Auth.DeleteWebSession(previous.Value)
	}
	seconds := int(auth.WebSessionTTL.Seconds())
	setSessionCookie(w, s.Auth.CreateWebSession(key), seconds)
	writeOK(w, map[string]any{
		"role":       library.RoleEditor,
		"channel":    library.ChannelLanWeb,
		"expires_in": seconds,
	})
}

func (s *Server) handleDeleteSession(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || accessFrom(r).Principal != auth.PrincipalWebSession {
		writeError(w, http.StatusUnauthorized, CodeUnauthorized, "需要当前 Web 会话")
		return
	}
	s.Auth.DeleteWebSession(cookie.Value)
	setSessionCookie(w, "", -1)
	writeSuccess(w)
}
