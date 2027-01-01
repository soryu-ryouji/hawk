package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/auth"
	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

const (
	discoveryPort = 27374
	pairTTL       = 90 * time.Second
	maxPending    = 8
	onlineWindow  = 30 * time.Second
	pairProtocol  = 3
)

type lanListener struct {
	server *http.Server
	done   chan struct{}
}

type listenerStatus struct {
	preferredPort int
	Active        bool
	Port          int
	Error         string
}

type lanStatuses struct {
	Web  listenerStatus
	Peer listenerStatus
}

// LANSupervisor 负责 Web/Peer 双监听、UDP 发现与配对请求。
type LANSupervisor struct {
	base *Server

	lifecycleMu sync.Mutex // 串行执行 Rebind 和 Close
	mu          sync.Mutex
	webServer   *lanListener
	peerServer  *lanListener
	status      lanStatuses

	pairMu   sync.Mutex
	pairs    map[string]*pairTicket
	peerSeen map[string]int64

	udpConn *net.UDPConn
	closed  bool
}

type pairTicket struct {
	ID         string
	ClientName string
	CreatedAt  time.Time
	ExpiresAt  time.Time
	State      string // pending / approved / denied
	KeyID      string
	Reverse    *reversePeerDTO
}

type reversePeerDTO struct {
	PeerID          string   `json:"peer_id"`
	Name            string   `json:"name"`
	LibraryName     string   `json:"library_name"`
	URLs            []string `json:"urls"`
	PeerKey         string   `json:"peer_key"`
	TargetLibraryID string   `json:"target_library_id,omitempty"`
}

func NewLANSupervisor(base *Server) *LANSupervisor {
	sup := &LANSupervisor{
		base:     base,
		pairs:    map[string]*pairTicket{},
		peerSeen: map[string]int64{},
	}
	base.LAN = sup
	return sup
}

func (s *LANSupervisor) Start() {
	s.Rebind()
}

func (s *LANSupervisor) Close() {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	s.stopListeners(true, true)
}

// 调用者持有 lifecycleMu。先清空旧监听状态，再在状态锁外等待请求退出。
// 请求处理器仍可能调用 Status 或 RecordPeerActivity，不能持有 mu 等它们返回。
func (s *LANSupervisor) stopListeners(web, peer bool) {
	s.mu.Lock()
	var closing []*lanListener
	if web {
		closing = append(closing, s.webServer)
		s.webServer = nil
		s.status.Web = listenerStatus{}
	}
	if peer {
		closing = append(closing, s.peerServer)
		s.peerServer = nil
		s.status.Peer = listenerStatus{}
		if s.udpConn != nil {
			_ = s.udpConn.Close()
			s.udpConn = nil
		}
	}
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	for _, listener := range closing {
		if listener == nil {
			continue
		}
		wg.Go(func() {
			if err := listener.server.Shutdown(ctx); err != nil {
				_ = listener.server.Close()
			}
			// 快速重绑时，Shutdown 可能早于 Serve 登记监听器。等 Serve 释放端口。
			<-listener.done
		})
	}
	wg.Wait()
}

func (s *LANSupervisor) Status() lanStatuses {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status
}

func (s *LANSupervisor) RecordPeerActivity(keyID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.peerSeen[keyID] = time.Now().UnixMilli()
}

func (s *LANSupervisor) Clients() []lanClientDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UnixMilli()
	keys := s.base.Auth.Keys.List()
	out := make([]lanClientDTO, 0)
	for keyID, lastSeen := range s.peerSeen {
		var key *auth.KeyInfo
		for i := range keys {
			if keys[i].ID == keyID {
				key = &keys[i]
				break
			}
		}
		if key == nil {
			continue
		}
		client := lanClientDTO{
			KeyID:      key.ID,
			Label:      key.Label,
			LastSeenMS: lastSeen,
			Online:     now-lastSeen <= int64(onlineWindow/time.Millisecond),
		}
		if key.PeerID != "" {
			client.PeerID = &key.PeerID
		}
		if key.LibraryName != "" {
			client.LibraryName = &key.LibraryName
		}
		if key.URL != "" {
			client.URL = &key.URL
		}
		out = append(out, client)
	}
	return out
}

// Rebind 按当前配置收敛两个监听器。
func (s *LANSupervisor) Rebind() {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closed {
		return
	}

	config := s.base.Lib.Config.Current().Web
	webWanted := config.Enabled && len(s.base.Auth.Keys.List()) > 0
	peerWanted := config.PeerEnabled
	status := s.Status()
	// 绑定到备用端口后，配置不变就保留连接；另一端显式改到该端口时需让出。
	webChanged := status.Web.needsRebind(webWanted, config.Port) || (peerWanted && status.Web.Port == config.PeerPort)
	peerChanged := status.Peer.needsRebind(peerWanted, config.PeerPort) || (webWanted && status.Peer.Port == config.Port)
	if !webChanged && !peerChanged {
		return
	}
	// 两个端口可能互换，必须先释放全部受影响的端口再尝试绑定。
	s.stopListeners(webChanged, peerChanged)
	s.mu.Lock()
	defer s.mu.Unlock()
	if webChanged && webWanted {
		s.webServer, s.status.Web = s.bind(config.Port, ModeWeb, config.PeerPort)
	}
	if peerChanged && peerWanted {
		s.peerServer, s.status.Peer = s.bind(config.PeerPort, ModePeer, config.Port)
		if s.peerServer != nil {
			s.startDiscoveryLocked()
		}
	}
}

func (status listenerStatus) needsRebind(wanted bool, port int) bool {
	if !wanted {
		return status.Active || status.Error != ""
	}
	return !status.Active || status.preferredPort != port
}

func (s *LANSupervisor) bind(port int, mode ListenerMode, otherPort int) (*lanListener, listenerStatus) {
	actualPort := port
	var listener net.Listener
	var err error
	for attempt := 0; attempt <= 32; attempt++ {
		if actualPort == otherPort {
			actualPort++
			continue
		}
		listener, err = net.Listen("tcp", fmt.Sprintf("0.0.0.0:%d", actualPort))
		if err == nil {
			break
		}
		actualPort++
	}
	if listener == nil {
		return nil, listenerStatus{Error: fmt.Sprintf("端口 %d 绑定失败: %v", port, err)}
	}
	handler := NewServer(s.base.Lib, s.base.Auth, mode, s.base.WebDist)
	handler.LAN = s
	handler.AI = s.base.AI
	server := handler.HTTPServer()
	done := make(chan struct{})
	go func() {
		defer close(done)
		if serveErr := server.Serve(listener); serveErr != nil && serveErr != http.ErrServerClosed {
			fmt.Printf("LAN %s 监听退出: %v\n", modeName(mode), serveErr)
		}
	}()
	return &lanListener{server: server, done: done}, listenerStatus{Active: true, Port: actualPort, preferredPort: port}
}

func modeName(mode ListenerMode) string {
	if mode == ModeWeb {
		return "web"
	}
	return "peer"
}

// ---------- UDP 发现 ----------

type discoveryMessage struct {
	Hawk        int    `json:"hawk"`
	Op          string `json:"op"`
	ID          string `json:"id"`
	Name        string `json:"name"`
	LibraryName string `json:"library_name"`
	PeerPort    int    `json:"peer_port"`
	TargetLibID string `json:"target_library_id"`
}

func (s *LANSupervisor) startDiscoveryLocked() {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: discoveryPort})
	if err != nil {
		fmt.Printf("UDP 发现监听失败（端口 %d）: %v\n", discoveryPort, err)
		return
	}
	s.udpConn = conn
	go s.discoveryResponder(conn)
}

func (s *LANSupervisor) discoveryResponder(conn *net.UDPConn) {
	buf := make([]byte, 4096)
	for {
		n, addr, err := conn.ReadFromUDP(buf)
		if err != nil {
			return
		}
		var message discoveryMessage
		if err := json.Unmarshal(buf[:n], &message); err != nil || message.Op != "probe" {
			continue
		}
		reply := s.announce()
		data, err := json.Marshal(reply)
		if err != nil {
			continue
		}
		_, _ = conn.WriteToUDP(data, addr)
	}
}

func (s *LANSupervisor) announce() discoveryMessage {
	status := s.Status()
	identity := s.base.Auth.Identity
	port := status.Peer.Port
	return discoveryMessage{
		Hawk:        1,
		Op:          "announce",
		ID:          identity.PeerID,
		Name:        identity.Name,
		LibraryName: s.base.Lib.LibraryName(),
		PeerPort:    port,
		TargetLibID: identity.LibraryID,
	}
}

// Discover 广播 probe 并收集 900ms 内的 announce。
func (s *LANSupervisor) Discover() ([]lanPeerDTO, error) {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = setBroadcast(conn)
	probe, _ := json.Marshal(discoveryMessage{Hawk: 1, Op: "probe", ID: s.base.Auth.Identity.PeerID})
	for _, addr := range broadcastAddresses() {
		_, _ = conn.WriteToUDP(probe, &net.UDPAddr{IP: addr, Port: discoveryPort})
	}
	// Tailscale 等三层覆盖网络没有广播域，广播探测到不了对端；用 tailnet 节点列表逐个单播。
	for _, ip := range tailscalePeerIPv4s() {
		_, _ = conn.WriteToUDP(probe, &net.UDPAddr{IP: ip, Port: discoveryPort})
	}

	peers := map[string]lanPeerDTO{}
	buf := make([]byte, 4096)
	deadline := time.Now().Add(900 * time.Millisecond)
	for {
		_ = conn.SetReadDeadline(deadline)
		n, from, err := conn.ReadFromUDP(buf)
		if err != nil {
			break
		}
		var message discoveryMessage
		if err := json.Unmarshal(buf[:n], &message); err != nil || message.Op != "announce" {
			continue
		}
		if message.ID == s.base.Auth.Identity.PeerID || message.PeerPort == 0 {
			continue
		}
		url := fmt.Sprintf("http://%s:%d", from.IP.String(), message.PeerPort)
		peers[message.ID] = lanPeerDTO{
			ID:              message.ID,
			Name:            message.Name,
			LibraryName:     message.LibraryName,
			URL:             url,
			RequiresPairing: true,
			TargetLibraryID: message.TargetLibID,
		}
	}
	out := make([]lanPeerDTO, 0, len(peers))
	for _, peer := range peers {
		out = append(out, peer)
	}
	return out, nil
}

func broadcastAddresses() []net.IP {
	addresses := []net.IP{net.IPv4bcast}
	interfaces, err := net.Interfaces()
	if err != nil {
		return addresses
	}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok || ipNet.IP.To4() == nil {
				continue
			}
			ip := ipNet.IP.To4()
			mask := ipNet.Mask
			if len(mask) != net.IPv4len {
				continue
			}
			broadcast := make(net.IP, net.IPv4len)
			for i := 0; i < net.IPv4len; i++ {
				broadcast[i] = ip[i] | ^mask[i]
			}
			addresses = append(addresses, broadcast)
		}
	}
	return addresses
}

// ---------- DTO ----------

// 仅本机管理员创建或单独查看时返回明文。
type lanAccessKeyDTO struct {
	auth.KeyInfo
	AccessKey string `json:"access_key"`
}

type lanSettingsDTO struct {
	Enabled         bool           `json:"enabled"`
	Port            int            `json:"port"`
	PeerPort        int            `json:"peer_port"`
	PeerID          string         `json:"peer_id"`
	TargetLibraryID string         `json:"target_library_id"`
	Name            string         `json:"name"`
	LibraryName     string         `json:"library_name"`
	Keys            []auth.KeyInfo `json:"keys"`
	Active          bool           `json:"active"`
	ActivePort      int            `json:"active_port,omitempty"`
	Error           string         `json:"error,omitempty"`
	PeerActive      bool           `json:"peer_active"`
	PeerEnabled     bool           `json:"peer_enabled"`
	PeerActivePort  int            `json:"peer_active_port,omitempty"`
	PeerError       string         `json:"peer_error,omitempty"`
}

type lanClientDTO struct {
	KeyID       string  `json:"key_id"`
	Label       string  `json:"label"`
	LastSeenMS  int64   `json:"last_seen_ms"`
	Online      bool    `json:"online"`
	PeerID      *string `json:"peer_id,omitempty"`
	LibraryName *string `json:"library_name,omitempty"`
	URL         *string `json:"url,omitempty"`
}

type lanPeerDTO struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	LibraryName     string `json:"library_name"`
	URL             string `json:"url"`
	RequiresPairing bool   `json:"requires_pairing"`
	TargetLibraryID string `json:"target_library_id"`
}

func (s *LANSupervisor) settingsDTO() lanSettingsDTO {
	config := s.base.Lib.Config.Current()
	status := s.Status()
	identity := s.base.Auth.Identity
	return lanSettingsDTO{
		Enabled:         config.Web.Enabled,
		Port:            config.Web.Port,
		PeerPort:        config.Web.PeerPort,
		PeerID:          identity.PeerID,
		TargetLibraryID: identity.LibraryID,
		Name:            identity.Name,
		LibraryName:     s.base.Lib.LibraryName(),
		Keys:            s.base.Auth.Keys.List(),
		Active:          status.Web.Active,
		ActivePort:      status.Web.Port,
		Error:           status.Web.Error,
		PeerActive:      status.Peer.Active,
		PeerEnabled:     config.Web.PeerEnabled,
		PeerActivePort:  status.Peer.Port,
		PeerError:       status.Peer.Error,
	}
}

// ---------- Handlers ----------

func (s *Server) handleLanGet(w http.ResponseWriter, r *http.Request) {
	writeOK(w, s.LAN.settingsDTO())
}

func (s *Server) handleLanPut(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled     bool  `json:"enabled"`
		PeerEnabled *bool `json:"peer_enabled"`
		Port        int   `json:"port"`
		PeerPort    int   `json:"peer_port"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if body.Port <= 0 || body.Port > 65535 || body.PeerPort <= 0 || body.PeerPort > 65535 {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "端口须为 1–65535")
		return
	}
	if body.Port == body.PeerPort {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "网站端口与直连端口不能相同")
		return
	}
	if body.PeerEnabled == nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "缺少 peer_enabled")
		return
	}
	if body.Enabled && !s.Lib.Config.Current().Web.Enabled && len(s.Auth.Keys.List()) == 0 {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "启用局域网访问前请至少创建一把访问密钥")
		return
	}
	web := library.WebSettings{Enabled: body.Enabled, PeerEnabled: *body.PeerEnabled, Port: body.Port, PeerPort: body.PeerPort}
	if _, err := s.Lib.Config.UpdateWeb(web); err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
		return
	}
	s.LAN.Rebind()
	writeOK(w, s.LAN.settingsDTO())
}

func (s *Server) handleLanConnectionInfo(w http.ResponseWriter, r *http.Request) {
	identity := s.Auth.Identity
	writeOK(w, map[string]any{
		"protocol":          pairProtocol,
		"peer_id":           identity.PeerID,
		"name":              identity.Name,
		"library_name":      s.Lib.LibraryName(),
		"peer_port":         s.LAN.Status().Peer.Port,
		"target_library_id": identity.LibraryID,
	})
}

func (s *Server) handleLanPeers(w http.ResponseWriter, r *http.Request) {
	peers, err := s.LAN.Discover()
	if err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
		return
	}
	writeOK(w, map[string]any{"peers": peers})
}

func (s *Server) handleLanClients(w http.ResponseWriter, r *http.Request) {
	writeOK(w, map[string]any{"clients": s.LAN.Clients()})
}

// 手动签发、配对批准与撤销都会影响网站监听状态，先更新监听再通知设置页。
func (s *Server) lanKeysChanged() {
	if s.LAN != nil {
		s.LAN.Rebind()
	}
	s.Lib.Bus.Publish(library.EventLanAccessChanged, map[string]bool{"changed": true})
}

func (s *Server) handleDeviceKeyCreate(w http.ResponseWriter, r *http.Request) {
	var body auth.KeyRequest
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	entry, err := s.Auth.Keys.Create(body)
	if err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	s.lanKeysChanged()
	writeDeviceKey(w, entry)
}

func (s *Server) handleDeviceKeyGet(w http.ResponseWriter, r *http.Request) {
	key, ok := s.Auth.Keys.Get(r.PathValue("key_id"))
	if !ok {
		writeError(w, http.StatusNotFound, CodeKeyNotFound, "设备密钥不存在")
		return
	}
	writeDeviceKey(w, key)
}

func writeDeviceKey(w http.ResponseWriter, key auth.KeyEntry) {
	w.Header().Set("Cache-Control", "no-store")
	writeOK(w, lanAccessKeyDTO{KeyInfo: key.KeyInfo, AccessKey: key.Secret})
}

func (s *Server) handleDeviceKeyDelete(w http.ResponseWriter, r *http.Request) {
	removed, err := s.Auth.Keys.Remove(r.PathValue("key_id"))
	if err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
		return
	}
	if !removed {
		writeError(w, http.StatusNotFound, CodeKeyNotFound, "设备密钥不存在")
		return
	}
	s.lanKeysChanged()
	writeOK(w, map[string]bool{"deleted": true})
}

// ---------- 配对 ----------

func (s *Server) handlePairRequestCreate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ClientName string          `json:"client_name"`
		Reverse    *reversePeerDTO `json:"reverse"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if strings.TrimSpace(body.ClientName) == "" {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "client_name 不能为空")
		return
	}
	ticket, err := s.LAN.createPair(body.ClientName, body.Reverse)
	if err != nil {
		writeError(w, http.StatusTooManyRequests, CodeInvalidParam, err.Error())
		return
	}
	writeOK(w, map[string]any{"request_id": ticket.ID, "expires_in_seconds": int(pairTTL.Seconds())})
}

func (s *LANSupervisor) createPair(clientName string, reverse *reversePeerDTO) (*pairTicket, error) {
	s.pairMu.Lock()
	defer s.pairMu.Unlock()
	now := time.Now()
	s.prunePairsLocked(now)
	pending := 0
	for _, ticket := range s.pairs {
		if ticket.State == "pending" {
			pending++
		}
	}
	if pending >= maxPending {
		return nil, fmt.Errorf("待确认配对请求过多")
	}
	ticket := &pairTicket{
		ID:         randomRequestID(),
		ClientName: clientName,
		CreatedAt:  now,
		ExpiresAt:  now.Add(pairTTL),
		State:      "pending",
		Reverse:    reverse,
	}
	s.pairs[ticket.ID] = ticket
	return ticket, nil
}

func (s *LANSupervisor) prunePairsLocked(now time.Time) {
	for id, ticket := range s.pairs {
		if !ticket.ExpiresAt.After(now) {
			delete(s.pairs, id)
		}
	}
}

func (s *LANSupervisor) pairLocked(id string) (*pairTicket, bool) {
	s.prunePairsLocked(time.Now())
	ticket, ok := s.pairs[id]
	return ticket, ok
}

func (s *Server) handlePairRequestStatus(w http.ResponseWriter, r *http.Request) {
	s.LAN.pairMu.Lock()
	ticket, ok := s.LAN.pairLocked(r.PathValue("request_id"))
	if !ok {
		s.LAN.pairMu.Unlock()
		writeOK(w, map[string]any{"protocol": pairProtocol, "status": "expired"})
		return
	}
	state, keyID := ticket.State, ticket.KeyID
	s.LAN.pairMu.Unlock()
	payload := map[string]any{"protocol": pairProtocol, "status": state}
	if state == "approved" {
		key, ok := s.Auth.Keys.Get(keyID)
		if !ok {
			writeOK(w, map[string]any{"protocol": pairProtocol, "status": "expired"})
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		payload["access_key"] = key.Secret
		payload["peer_id"] = s.Auth.Identity.PeerID
		payload["name"] = s.Auth.Identity.Name
		payload["library_name"] = s.Lib.LibraryName()
		payload["target_library_id"] = s.Auth.Identity.LibraryID
	}
	writeOK(w, payload)
}

func (s *Server) handlePairRequestList(w http.ResponseWriter, r *http.Request) {
	s.LAN.pairMu.Lock()
	s.LAN.prunePairsLocked(time.Now())
	out := make([]map[string]any, 0)
	for _, ticket := range s.LAN.pairs {
		if ticket.State != "pending" {
			continue
		}
		payload := map[string]any{
			"id":            ticket.ID,
			"client_name":   ticket.ClientName,
			"created_at_ms": ticket.CreatedAt.UnixMilli(),
			"expires_at_ms": ticket.ExpiresAt.UnixMilli(),
		}
		out = append(out, payload)
	}
	s.LAN.pairMu.Unlock()
	writeOK(w, map[string]any{"requests": out})
}

func (s *Server) handlePairRequestDecision(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Allow bool `json:"allow"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	approved := false
	s.LAN.pairMu.Lock()
	defer func() {
		s.LAN.pairMu.Unlock()
		if approved {
			s.lanKeysChanged()
		}
	}()
	ticket, ok := s.LAN.pairLocked(r.PathValue("request_id"))
	if !ok {
		writeError(w, http.StatusNotFound, CodeInvalidParam, "配对请求不存在或已过期")
		return
	}
	if ticket.State != "pending" {
		writeError(w, http.StatusConflict, CodeInvalidParam, "配对请求已处理")
		return
	}
	if !body.Allow {
		ticket.State = "denied"
		ticket.Reverse = nil
		writeOK(w, map[string]any{"status": "denied", "peer": nil})
		return
	}
	if len(s.Auth.Keys.List()) >= 32 {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "直连访问密钥已达上限")
		return
	}
	key, err := s.Auth.Keys.Create(auth.KeyRequest{
		Label:       ticket.ClientName,
		PeerID:      reversePeerID(ticket.Reverse),
		LibraryName: reverseLibraryName(ticket.Reverse),
		URL:         firstURL(ticket.Reverse),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
		return
	}
	ticket.State = "approved"
	ticket.KeyID = key.ID
	approved = true
	var peer *lanPairedPeerDTO
	if ticket.Reverse != nil {
		peer = &lanPairedPeerDTO{
			ID:              ticket.Reverse.PeerID,
			Name:            ticket.Reverse.Name,
			LibraryName:     ticket.Reverse.LibraryName,
			URL:             firstURL(ticket.Reverse),
			PeerKey:         ticket.Reverse.PeerKey,
			TargetLibraryID: ticket.Reverse.TargetLibraryID,
		}
	}
	ticket.Reverse = nil
	w.Header().Set("Cache-Control", "no-store")
	writeOK(w, map[string]any{"status": "approved", "peer": peer})
}

type lanPairedPeerDTO struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	LibraryName     string `json:"library_name"`
	URL             string `json:"url"`
	PeerKey         string `json:"peer_key"`
	TargetLibraryID string `json:"target_library_id"`
}

func reversePeerID(reverse *reversePeerDTO) string {
	if reverse == nil {
		return ""
	}
	return reverse.PeerID
}
func reverseLibraryName(reverse *reversePeerDTO) string {
	if reverse == nil {
		return ""
	}
	return reverse.LibraryName
}
func firstURL(reverse *reversePeerDTO) string {
	if reverse == nil || len(reverse.URLs) == 0 {
		return ""
	}
	return reverse.URLs[0]
}

func randomRequestID() string {
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}
