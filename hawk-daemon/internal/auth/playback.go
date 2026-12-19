package auth

import (
	"sync"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

const playbackTTL = 2 * time.Hour

type playbackSession struct {
	LibraryID string
	ItemID    string
	Path      string
	Access    AccessContext
	ExpiresAt time.Time
}

type playbackSessions struct {
	mu    sync.Mutex
	items map[string]playbackSession
	now   func() time.Time
}

func newPlaybackSessions() *playbackSessions {
	return &playbackSessions{items: map[string]playbackSession{}, now: time.Now}
}

// CreatePlayback 创建绑定素材库、内容、位置和原授权主体的短期会话。
func (s *Service) CreatePlayback(access AccessContext, itemID, path string) (string, time.Time, bool) {
	if access.Require(library.CapRead) != nil || itemID == "" || path == "" {
		return "", time.Time{}, false
	}
	ticket := randomHex(32)
	now := s.playback.now()
	session := playbackSession{
		LibraryID: s.Identity.LibraryID,
		ItemID:    itemID,
		Path:      path,
		Access:    access,
		ExpiresAt: now.Add(playbackTTL),
	}
	s.playback.mu.Lock()
	defer s.playback.mu.Unlock()
	for id, existing := range s.playback.items {
		if !existing.ExpiresAt.After(now) {
			delete(s.playback.items, id)
		}
	}
	s.playback.items[ticket] = session
	return ticket, session.ExpiresAt, true
}

// ResolvePlayback 每次使用都复查绑定关系、AccessKey 和通道，再滑动续期。
func (s *Service) ResolvePlayback(ticket, itemID, path string, channel library.Channel) (AccessContext, bool) {
	now := s.playback.now()
	s.playback.mu.Lock()
	defer s.playback.mu.Unlock()
	session, ok := s.playback.items[ticket]
	if !ok {
		return AccessContext{}, false
	}
	if !session.ExpiresAt.After(now) {
		delete(s.playback.items, ticket)
		return AccessContext{}, false
	}
	if session.LibraryID != s.Identity.LibraryID || session.ItemID != itemID || session.Path != path || session.Access.Channel != channel {
		return AccessContext{}, false
	}
	access := session.Access
	switch access.Principal {
	case PrincipalProcessAdmin:
		if access.KeyID != "" || access.Channel != library.ChannelLoopback {
			return AccessContext{}, false
		}
		access.Role = library.RoleAdmin
	case PrincipalAccessKey, PrincipalWebSession:
		if access.KeyID == "" {
			return AccessContext{}, false
		}
		if _, valid := s.Keys.Get(access.KeyID); !valid {
			delete(s.playback.items, ticket)
			return AccessContext{}, false
		}
		access.Role = library.RoleEditor
	default:
		return AccessContext{}, false
	}
	if access.Require(library.CapRead) != nil {
		return AccessContext{}, false
	}
	session.ExpiresAt = now.Add(playbackTTL)
	s.playback.items[ticket] = session
	return access, true
}

// DeletePlayback 仅允许当前进程管理员或同一 AccessKey 主体释放会话。
func (s *Service) DeletePlayback(ticket string, access AccessContext) bool {
	s.playback.mu.Lock()
	defer s.playback.mu.Unlock()
	session, ok := s.playback.items[ticket]
	if !ok || !samePlaybackSubject(session.Access, access) {
		return false
	}
	delete(s.playback.items, ticket)
	return true
}

func samePlaybackSubject(owner, current AccessContext) bool {
	if owner.Principal == PrincipalProcessAdmin || current.Principal == PrincipalProcessAdmin {
		return owner.Principal == PrincipalProcessAdmin && current.Principal == PrincipalProcessAdmin
	}
	return owner.KeyID != "" && owner.KeyID == current.KeyID
}
