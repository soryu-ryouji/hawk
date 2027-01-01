package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// UpdatePhase is the persisted lifecycle of an update operation.
type UpdatePhase string

const (
	PhaseIdle        UpdatePhase = "idle"
	PhaseChecking    UpdatePhase = "checking"
	PhaseDownloading UpdatePhase = "downloading"
	PhaseVerifying   UpdatePhase = "verifying"
	PhaseInstalling  UpdatePhase = "installing"
	PhaseStarted     UpdatePhase = "started"
	PhaseSucceeded   UpdatePhase = "succeeded"
	PhaseFailed      UpdatePhase = "failed"
)

type UpdateState struct {
	OperationID string      `json:"operation_id,omitempty"`
	State       UpdatePhase `json:"state"`
	Channel     string      `json:"channel,omitempty"`
	Version     string      `json:"version,omitempty"`
	Error       string      `json:"error,omitempty"`
	StartedAt   int64       `json:"started_at,omitempty"`
	FinishedAt  int64       `json:"finished_at,omitempty"`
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

// ReleaseProvider isolates release discovery from the operation state machine.
type ReleaseProvider interface {
	Release(ctx context.Context, channel string) (githubRelease, error)
}
type Verifier interface {
	Verify(ctx context.Context, zip, checksumURL string) error
}
type Executor interface{ Execute(zip string) error }
type AuditStore interface {
	Load() (UpdateState, error)
	Save(UpdateState) error
}

type fileAuditStore struct{ path string }

func (a fileAuditStore) Load() (UpdateState, error) {
	b, e := os.ReadFile(a.path)
	if os.IsNotExist(e) {
		return UpdateState{State: PhaseIdle}, nil
	}
	var s UpdateState
	if e == nil {
		e = json.Unmarshal(b, &s)
	}
	return s, e
}
func (a fileAuditStore) Save(s UpdateState) error {
	if e := os.MkdirAll(filepath.Dir(a.path), 0700); e != nil {
		return e
	}
	b, e := json.Marshal(s)
	if e != nil {
		return e
	}
	tmp := a.path + ".tmp"
	if e = os.WriteFile(tmp, b, 0600); e != nil {
		return e
	}
	return os.Rename(tmp, a.path)
}

type githubReleaseProvider struct{}

func (githubReleaseProvider) Release(ctx context.Context, channel string) (githubRelease, error) {
	u := "https://api.github.com/repos/soryu-ryouji/hawk/releases/latest"
	if channel == "nightly" {
		u = "https://api.github.com/repos/soryu-ryouji/hawk/releases/tags/nightly"
	}
	r, e := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if e != nil {
		return githubRelease{}, e
	}
	r.Header.Set("Accept", "application/vnd.github+json")
	r.Header.Set("User-Agent", "hawk-daemon")
	resp, e := http.DefaultClient.Do(r)
	if e != nil {
		return githubRelease{}, e
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return githubRelease{}, fmt.Errorf("Release 请求失败: HTTP %d", resp.StatusCode)
	}
	var rel githubRelease
	e = json.NewDecoder(resp.Body).Decode(&rel)
	return rel, e
}

type shaVerifier struct{}

func (shaVerifier) Verify(ctx context.Context, zip, checksumURL string) error {
	req, e := http.NewRequestWithContext(ctx, http.MethodGet, checksumURL, nil)
	if e != nil {
		return e
	}
	r, e := http.DefaultClient.Do(req)
	if e != nil {
		return e
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return fmt.Errorf("Release 缺少 sha256 校验文件")
	}
	b, e := io.ReadAll(io.LimitReader(r.Body, 4097))
	if e != nil {
		return e
	}
	fields := strings.Fields(string(b))
	if len(b) > 4096 || len(fields) == 0 || len(fields[0]) != 64 {
		return fmt.Errorf("Release sha256 校验文件格式错误")
	}
	expected := strings.ToLower(fields[0])
	f, e := os.Open(zip)
	if e != nil {
		return e
	}
	h := sha256.New()
	_, e = io.Copy(h, f)
	f.Close()
	if e != nil {
		return e
	}
	if hex.EncodeToString(h.Sum(nil)) != expected {
		return fmt.Errorf("更新包 sha256 校验失败")
	}
	return nil
}

type processExecutor struct{}

func (processExecutor) Execute(zip string) error { return launchUpdater(zip) }

const updateNetworkTimeout = 10 * time.Minute

type updateOperation struct {
	mu        sync.Mutex
	state     UpdateState
	store     AuditStore
	provider  ReleaseProvider
	verifier  Verifier
	executor  Executor
	timeout   time.Duration
	handedOff bool // 已交给外部安装器；本进程退出前不能二次启动安装器。
}

func (o *updateOperation) snapshot() UpdateState { o.mu.Lock(); defer o.mu.Unlock(); return o.state }
func (o *updateOperation) transition(p UpdatePhase, version, message string) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if p == PhaseStarted {
		o.handedOff = true
	}
	next := o.state
	next.State = p
	next.Version = version
	next.Error = message
	if p == PhaseFailed || p == PhaseSucceeded || p == PhaseStarted {
		next.FinishedAt = time.Now().UnixMilli()
	}
	if err := o.store.Save(next); err != nil {
		next.State = PhaseFailed
		if next.Error != "" {
			next.Error += "; "
		}
		next.Error += "更新状态持久化失败: " + err.Error()
		next.FinishedAt = time.Now().UnixMilli()
		o.state = next
		_ = o.store.Save(next)
		return err
	}
	o.state = next
	return nil
}

func newUpdateOperation(s *Server) *updateOperation {
	store := fileAuditStore{filepath.Join(s.Lib.Paths.HawkDir, "update-operation.json")}
	st, e := store.Load()
	if e != nil || st.State == "" {
		st = UpdateState{State: PhaseFailed, Error: "无法读取上一次更新状态", FinishedAt: time.Now().UnixMilli()}
	}
	if st.State != PhaseIdle && st.State != PhaseFailed && st.State != PhaseSucceeded && st.State != PhaseStarted {
		interrupted := st.State
		st.State = PhaseFailed
		st.Error = "更新进程在阶段 " + string(interrupted) + " 中断"
		st.FinishedAt = time.Now().UnixMilli()
		if err := store.Save(st); err != nil {
			st.Error += "; 更新状态持久化失败: " + err.Error()
		}
	}
	return &updateOperation{state: st, store: store, provider: githubReleaseProvider{}, verifier: shaVerifier{}, executor: processExecutor{}, timeout: updateNetworkTimeout}
}
func (s *Server) getUpdateOperation() *updateOperation {
	s.updateMu.Lock()
	defer s.updateMu.Unlock()
	if s.updateOp == nil {
		s.updateOp = newUpdateOperation(s)
	}
	return s.updateOp
}

func (s *Server) handleUpdateStatus(w http.ResponseWriter, r *http.Request) {
	writeOK(w, s.getUpdateOperation().snapshot())
}
func (s *Server) handleUpdateApply(w http.ResponseWriter, r *http.Request) {
	var req updateRequest
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if decoder.Decode(&req) != nil || decoder.Decode(new(any)) != io.EOF || (req.Channel != "stable" && req.Channel != "nightly") {
		writeError(w, 400, CodeInvalidParam, "channel must be stable or nightly")
		return
	}
	o := s.getUpdateOperation()
	o.mu.Lock()
	if o.handedOff || (o.state.State != PhaseIdle && o.state.State != PhaseFailed && o.state.State != PhaseSucceeded && o.state.State != PhaseStarted) {
		o.mu.Unlock()
		writeError(w, 409, CodeThrottled, "update already running")
		return
	}
	id := newOperationID()
	st := UpdateState{OperationID: id, State: PhaseChecking, Channel: req.Channel, StartedAt: time.Now().UnixMilli()}
	if err := o.store.Save(st); err != nil {
		o.mu.Unlock()
		writeError(w, 500, CodeInternal, err.Error())
		return
	}
	o.state = st
	o.mu.Unlock()
	go s.runUpdate(o, req.Channel)
	writeJSON(w, 202, envelope{Status: "success", Data: st})
}
func newOperationID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
func (s *Server) runUpdate(o *updateOperation, channel string) {
	timeout := o.timeout
	if timeout <= 0 {
		timeout = updateNetworkTimeout
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if runtime.GOOS != "windows" {
		o.transition(PhaseFailed, "", "整包 updater 当前仅支持 Windows")
		return
	}
	rel, e := o.provider.Release(ctx, channel)
	if e != nil {
		o.transition(PhaseFailed, "", e.Error())
		return
	}
	var asset string
	for _, a := range rel.Assets {
		if a.Name == "hawk-windows-x64.zip" {
			asset = a.URL
		}
	}
	if asset == "" {
		o.transition(PhaseFailed, rel.TagName, "Release 缺少 hawk-windows-x64.zip")
		return
	}
	if o.transition(PhaseDownloading, rel.TagName, "") != nil {
		return
	}
	// 安装器需要等 daemon 退出后才会读取文件；多进程不能复用同一个下载路径。
	dir, e := os.MkdirTemp("", "hawk-apply-*")
	if e != nil {
		o.transition(PhaseFailed, rel.TagName, e.Error())
		return
	}
	handedOff := false
	defer func() {
		if !handedOff {
			_ = os.RemoveAll(dir)
		}
	}()
	zip := filepath.Join(dir, "hawk-windows-x64.zip")
	req, e := http.NewRequestWithContext(ctx, http.MethodGet, asset, nil)
	if e != nil {
		o.transition(PhaseFailed, rel.TagName, e.Error())
		return
	}
	r, e := http.DefaultClient.Do(req)
	if e != nil {
		o.transition(PhaseFailed, rel.TagName, e.Error())
		return
	}
	if r.StatusCode != http.StatusOK {
		r.Body.Close()
		o.transition(PhaseFailed, rel.TagName, fmt.Sprintf("更新包下载失败: HTTP %d", r.StatusCode))
		return
	}
	f, e := os.Create(zip)
	if e == nil {
		_, e = io.Copy(f, r.Body)
		if closeErr := f.Close(); e == nil {
			e = closeErr
		}
	}
	r.Body.Close()
	if e != nil {
		o.transition(PhaseFailed, rel.TagName, e.Error())
		return
	}
	if o.transition(PhaseVerifying, rel.TagName, "") != nil {
		return
	}
	if e = o.verifier.Verify(ctx, zip, asset+".sha256"); e != nil {
		o.transition(PhaseFailed, rel.TagName, e.Error())
		return
	}
	if o.transition(PhaseInstalling, rel.TagName, "") != nil {
		return
	}
	if e = o.executor.Execute(zip); e != nil {
		o.transition(PhaseFailed, rel.TagName, e.Error())
		return
	}
	handedOff = true
	o.transition(PhaseStarted, rel.TagName, "")
}
