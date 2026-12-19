package auth

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func TestPlaybackBindingRevocationAndSlidingExpiry(t *testing.T) {
	identity := Identity{LibraryID: "library"}
	svc, err := NewService("admin", filepath.Join(t.TempDir(), "identity"), identity)
	if err != nil {
		t.Fatal(err)
	}
	key, err := svc.Keys.Create(KeyRequest{Label: "native"})
	if err != nil {
		t.Fatal(err)
	}
	access := AccessContext{Principal: PrincipalAccessKey, KeyID: key.ID, Role: library.RoleEditor, Channel: library.ChannelLanPeer}
	ticket, expires, ok := svc.CreatePlayback(access, "item", "video/a.mp4")
	if !ok || len(ticket) != 64 || !expires.After(time.Now()) {
		t.Fatalf("create playback = %q %v %v", ticket, expires, ok)
	}
	now := time.Now()
	svc.playback.now = func() time.Time { return now }
	for _, tc := range []struct {
		item, path, libraryID string
		channel               library.Channel
	}{
		{item: "other", path: "video/a.mp4", libraryID: "library", channel: library.ChannelLanPeer},
		{item: "item", path: "video/b.mp4", libraryID: "library", channel: library.ChannelLanPeer},
		{item: "item", path: "video/a.mp4", libraryID: "library", channel: library.ChannelLanWeb},
	} {
		if _, ok := svc.ResolvePlayback(ticket, tc.item, tc.path, tc.channel); ok {
			t.Fatalf("binding bypass: %+v", tc)
		}
	}
	now = expires.Add(-time.Minute)
	if _, ok := svc.ResolvePlayback(ticket, "item", "video/a.mp4", library.ChannelLanPeer); !ok {
		t.Fatal("valid playback rejected")
	}
	now = expires.Add(playbackTTL - 2*time.Minute)
	if _, ok := svc.ResolvePlayback(ticket, "item", "video/a.mp4", library.ChannelLanPeer); !ok {
		t.Fatal("sliding expiration did not extend the session")
	}
	if _, err := svc.Keys.Remove(key.ID); err != nil {
		t.Fatal(err)
	}
	if _, ok := svc.ResolvePlayback(ticket, "item", "video/a.mp4", library.ChannelLanPeer); ok {
		t.Fatal("revoked AccessKey playback accepted")
	}
}

func TestPlaybackDeleteOwnerAndExpiry(t *testing.T) {
	svc, err := NewService("admin", filepath.Join(t.TempDir(), "identity"), Identity{LibraryID: "library"})
	if err != nil {
		t.Fatal(err)
	}
	first, err := svc.Keys.Create(KeyRequest{Label: "first"})
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.Keys.Create(KeyRequest{Label: "second"})
	if err != nil {
		t.Fatal(err)
	}
	owner := AccessContext{Principal: PrincipalAccessKey, KeyID: first.ID, Role: library.RoleEditor, Channel: library.ChannelLanPeer}
	other := AccessContext{Principal: PrincipalAccessKey, KeyID: second.ID, Role: library.RoleEditor, Channel: library.ChannelLanPeer}
	ticket, _, ok := svc.CreatePlayback(owner, "item", "a.mp4")
	if !ok {
		t.Fatal("create failed")
	}
	if svc.DeletePlayback(ticket, other) {
		t.Fatal("another AccessKey deleted the session")
	}
	webSameKey := AccessContext{Principal: PrincipalWebSession, KeyID: first.ID, Role: library.RoleEditor, Channel: library.ChannelLanWeb}
	if !svc.DeletePlayback(ticket, webSameKey) {
		t.Fatal("same AccessKey subject could not delete the session")
	}
	if _, ok := svc.ResolvePlayback(ticket, "item", "a.mp4", library.ChannelLanPeer); ok {
		t.Fatal("deleted session still resolves")
	}

	now := time.Now()
	svc.playback.now = func() time.Time { return now }
	ticket, _, _ = svc.CreatePlayback(owner, "item", "a.mp4")
	now = now.Add(playbackTTL + time.Second)
	if _, ok := svc.ResolvePlayback(ticket, "item", "a.mp4", library.ChannelLanPeer); ok {
		t.Fatal("expired session still resolves")
	}
}
