package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

type UpdateState struct {
	State     string `json:"state"`
	Channel   string `json:"channel,omitempty"`
	Version   string `json:"version,omitempty"`
	Error     string `json:"error,omitempty"`
	StartedAt int64  `json:"started_at,omitempty"`
}
type updateRequest struct {
	Channel string `json:"channel"`
}
type githubRelease struct {
	TagName string `json:"tag_name"`
	Assets  []struct {
		Name string `json:"name"`
		URL  string `json:"browser_download_url"`
	} `json:"assets"`
}

func (s *Server) handleUpdateStatus(w http.ResponseWriter, r *http.Request) {
	s.updateMu.Lock()
	state := s.updateState
	if state.State == "" {
		state.State = "idle"
	}
	s.updateMu.Unlock()
	writeOK(w, state)
}
func (s *Server) handleUpdateApply(w http.ResponseWriter, r *http.Request) {
	var req updateRequest
	if err := decodeJSON(r, &req); err != nil || (req.Channel != "stable" && req.Channel != "nightly") {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "channel must be stable or nightly")
		return
	}
	s.updateMu.Lock()
	if s.updateState.State != "" && s.updateState.State != "idle" && s.updateState.State != "failed" && s.updateState.State != "succeeded" {
		s.updateMu.Unlock()
		writeError(w, http.StatusConflict, CodeThrottled, "update already running")
		return
	}
	s.updateState = UpdateState{State: "checking", Channel: req.Channel, StartedAt: time.Now().UnixMilli()}
	s.updateMu.Unlock()
	go s.runUpdate(req.Channel)
	writeJSON(w, http.StatusAccepted, envelope{Status: "success", Data: map[string]string{"state": "checking"}})
}
func (s *Server) runUpdate(channel string) {
	set := func(st, ver, msg string) {
		s.updateMu.Lock()
		s.updateState.State = st
		s.updateState.Version = ver
		s.updateState.Error = msg
		s.updateMu.Unlock()
	}
	if runtime.GOOS != "windows" {
		set("failed", "", "整包 updater 当前仅支持 Windows")
		return
	}
	relURL := "https://api.github.com/repos/soryu-ryouji/hawk/releases/latest"
	if channel == "nightly" {
		relURL = "https://api.github.com/repos/soryu-ryouji/hawk/releases/tags/nightly"
	}
	req, _ := http.NewRequest(http.MethodGet, relURL, nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "hawk-daemon")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		set("failed", "", err.Error())
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		set("failed", "", fmt.Sprintf("Release 请求失败: HTTP %d", resp.StatusCode))
		return
	}
	var rel githubRelease
	if err = json.NewDecoder(resp.Body).Decode(&rel); err != nil {
		set("failed", "", err.Error())
		return
	}
	var assetURL string
	for _, a := range rel.Assets {
		if a.Name == "hawk-windows-x64.zip" {
			assetURL = a.URL
			break
		}
	}
	if assetURL == "" {
		set("failed", rel.TagName, "Release 缺少 hawk-windows-x64.zip")
		return
	}
	set("downloading", rel.TagName, "")
	tmpDir := filepath.Join(os.TempDir(), "hawk-update")
	_ = os.MkdirAll(tmpDir, 0700)
	zip := filepath.Join(tmpDir, "hawk-windows-x64.zip")
	ar, _ := http.NewRequest(http.MethodGet, assetURL, nil)
	ar.Header.Set("Accept", "application/octet-stream")
	ar.Header.Set("User-Agent", "hawk-daemon")
	rr, err := http.DefaultClient.Do(ar)
	if err != nil {
		set("failed", rel.TagName, err.Error())
		return
	}
	defer rr.Body.Close()
	if rr.StatusCode != http.StatusOK {
		set("failed", rel.TagName, fmt.Sprintf("下载失败: HTTP %d", rr.StatusCode))
		return
	}
	f, err := os.Create(zip)
	if err != nil {
		set("failed", rel.TagName, err.Error())
		return
	}
	_, err = io.Copy(f, rr.Body)
	_ = f.Close()
	if err != nil {
		set("failed", rel.TagName, err.Error())
		return
	}
	set("verifying", rel.TagName, "")
	sr, err := http.Get(assetURL + ".sha256")
	if err != nil {
		set("failed", rel.TagName, err.Error())
		return
	}
	b, _ := io.ReadAll(sr.Body)
	_ = sr.Body.Close()
	if sr.StatusCode != http.StatusOK {
		set("failed", rel.TagName, "Release 缺少 sha256 校验文件")
		return
	}
	expected := strings.ToLower(regexp.MustCompile("[0-9a-fA-F]{64}").FindString(string(b)))
	h := sha256.New()
	hf, _ := os.Open(zip)
	_, _ = io.Copy(h, hf)
	_ = hf.Close()
	if expected == "" || hex.EncodeToString(h.Sum(nil)) != expected {
		set("failed", rel.TagName, "更新包 sha256 校验失败")
		return
	}
	set("installing", rel.TagName, "")
	if err = launchUpdater(zip); err != nil {
		set("failed", rel.TagName, err.Error())
		return
	}
	set("started", rel.TagName, "")
	time.Sleep(300 * time.Millisecond)
	os.Exit(0)
}
