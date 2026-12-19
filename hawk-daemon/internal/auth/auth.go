// Package auth 管理本机 admin token、局域网访问密钥与短期 Session。
// 纯局域网：密钥由目标 daemon 签发，请求经 HTTP Bearer 或 Web Session Cookie 出示。
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"sync"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func randomHex(nBytes int) string {
	buf := make([]byte, nBytes)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

// ---------- Session ----------

const WebSessionTTL = 30 * 24 * time.Hour

type webSession struct {
	KeyID     string
	LibraryID string
	Expires   time.Time
}

// Sessions 管理 LAN Web 的 HttpOnly Session。
type Sessions struct {
	mu    sync.Mutex
	items map[string]webSession
}

func NewSessions() *Sessions { return &Sessions{items: map[string]webSession{}} }

func (s *Sessions) Create(key KeyEntry) string {
	token := randomHex(32)
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for id, session := range s.items {
		if !session.Expires.After(now) {
			delete(s.items, id)
		}
	}
	s.items[token] = webSession{KeyID: key.ID, LibraryID: key.LibraryID, Expires: now.Add(WebSessionTTL)}
	return token
}

func (s *Sessions) Resolve(token, libraryID string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, ok := s.items[token]
	if !ok || session.Expires.Before(time.Now()) || session.LibraryID != libraryID {
		if ok {
			delete(s.items, token)
		}
		return "", false
	}
	return session.KeyID, true
}

func (s *Sessions) Delete(token string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.items, token)
}

// ---------- 请求上下文 ----------

type Principal string

const (
	PrincipalProcessAdmin Principal = "process_admin"
	PrincipalAccessKey    Principal = "access_key"
	PrincipalWebSession   Principal = "web_session"
)

// AccessContext 是一次请求解析出的授权上下文。
type AccessContext struct {
	Principal Principal
	KeyID     string
	Role      library.Role
	Channel   library.Channel
}

func roleCaps(role library.Role) library.Capability {
	switch role {
	case library.RoleViewer:
		return library.CapRead
	case library.RoleImporter:
		return library.CapRead | library.CapImport
	case library.RoleEditor:
		return library.CapRead | library.CapImport | library.CapEdit
	case library.RoleAdmin:
		return library.CapRead | library.CapImport | library.CapEdit | library.CapManage
	}
	return 0
}

func channelCeiling(channel library.Channel) library.Capability {
	switch channel {
	case library.ChannelLoopback:
		return library.CapRead | library.CapImport | library.CapEdit | library.CapManage
	case library.ChannelLanWeb, library.ChannelLanPeer:
		return library.CapRead | library.CapImport | library.CapEdit
	}
	return 0
}

func (c AccessContext) Capabilities() library.Capability {
	return roleCaps(c.Role) & channelCeiling(c.Channel)
}

func (c AccessContext) Require(cap library.Capability) error {
	if c.Capabilities()&cap != 0 {
		return nil
	}
	return fmt.Errorf("role %s cannot perform %s over %s", c.Role, cap, c.Channel)
}

// Identity 是本机在局域网中的稳定标识（不承担密码学身份）。
type Identity struct {
	PeerID      string
	DeviceID    string
	Name        string
	LibraryID   string
	LibraryName string
}

// Service 组合 admin token、AccessKey 与 Web Session。
type Service struct {
	AdminToken string
	Keys       *KeyStore
	Sessions   *Sessions
	Identity   Identity
	playback   *playbackSessions
}

func NewService(adminToken, identityDir string, identity Identity) (*Service, error) {
	keys, err := OpenKeyStore(identityDir, identity.LibraryID)
	if err != nil {
		return nil, err
	}
	if adminToken == "" {
		adminToken = randomHex(32)
	}
	return &Service{
		AdminToken: adminToken,
		Keys:       keys,
		Sessions:   NewSessions(),
		Identity:   identity,
		playback:   newPlaybackSessions(),
	}, nil
}

// ResolveCredential 解析 Bearer 凭证；mode 由监听器决定。
func (s *Service) ResolveCredential(credential string, channel library.Channel) (AccessContext, bool) {
	if credential == "" {
		return AccessContext{}, false
	}
	if channel == library.ChannelLoopback && subtle.ConstantTimeCompare([]byte(credential), []byte(s.AdminToken)) == 1 {
		return AccessContext{Principal: PrincipalProcessAdmin, Role: library.RoleAdmin, Channel: channel}, true
	}
	if key, ok := s.Keys.Resolve(credential); ok {
		return AccessContext{Principal: PrincipalAccessKey, KeyID: key.ID, Role: library.RoleEditor, Channel: channel}, true
	}
	return AccessContext{}, false
}

// ResolveWebSession 每次请求都检查对应密钥，撤销密钥后会话立即失效。
func (s *Service) ResolveWebSession(token string) (AccessContext, bool) {
	keyID, ok := s.Sessions.Resolve(token, s.Identity.LibraryID)
	if !ok {
		return AccessContext{}, false
	}
	key, ok := s.Keys.Get(keyID)
	if !ok {
		s.Sessions.Delete(token)
		return AccessContext{}, false
	}
	return AccessContext{Principal: PrincipalWebSession, KeyID: key.ID, Role: library.RoleEditor, Channel: library.ChannelLanWeb}, true
}

func (s *Service) CreateWebSession(key KeyEntry) string {
	return s.Sessions.Create(key)
}

func (s *Service) DeleteWebSession(token string) { s.Sessions.Delete(token) }

// BuildIdentity 生成稳定 peer_id / device_id。
func BuildIdentity(hostname, root, libraryID, libraryName string) Identity {
	base := sha256.Sum256([]byte(hostname + "|" + root))
	peerID := hex.EncodeToString(base[:8])
	device := sha256.Sum256([]byte(root))
	return Identity{
		PeerID:      peerID,
		DeviceID:    "d_" + hex.EncodeToString(device[:8]),
		Name:        hostname,
		LibraryID:   libraryID,
		LibraryName: libraryName,
	}
}
