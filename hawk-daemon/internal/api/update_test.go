package api

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

type memoryUpdateStore struct {
	mu    sync.Mutex
	state UpdateState
}

func (s *memoryUpdateStore) Load() (UpdateState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state, nil
}

func (s *memoryUpdateStore) Save(state UpdateState) error {
	s.mu.Lock()
	s.state = state
	s.mu.Unlock()
	return nil
}

type releaseProviderFunc func(context.Context, string) (githubRelease, error)

func (f releaseProviderFunc) Release(ctx context.Context, channel string) (githubRelease, error) {
	return f(ctx, channel)
}

type failingUpdateStore struct{}

func (failingUpdateStore) Load() (UpdateState, error) {
	return UpdateState{State: PhaseIdle}, nil
}

func (failingUpdateStore) Save(UpdateState) error {
	return errors.New("save failed")
}

func TestUpdateApplySaveFailureAllowsRetry(t *testing.T) {
	op := &updateOperation{state: UpdateState{State: PhaseIdle}, store: failingUpdateStore{}}
	server := &Server{updateOp: op}
	apply := func() *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/api/v1/update/apply", strings.NewReader(`{"channel":"stable"}`))
		server.handleUpdateApply(response, request)
		return response
	}

	first := apply()
	second := apply()
	if first.Code != http.StatusInternalServerError || second.Code != http.StatusInternalServerError {
		t.Fatalf("first=%d second=%d, want two independent save failures", first.Code, second.Code)
	}
	if state := op.snapshot(); state.State != PhaseIdle || state.OperationID != "" {
		t.Fatalf("failed save changed the active operation: %+v", state)
	}
}

func TestUpdateRecoveryReportsInterruptedPhase(t *testing.T) {
	dir := t.TempDir()
	store := fileAuditStore{filepath.Join(dir, "update-operation.json")}
	if err := store.Save(UpdateState{State: PhaseDownloading, OperationID: "operation"}); err != nil {
		t.Fatal(err)
	}
	server := &Server{Lib: &library.Library{Paths: &library.Paths{HawkDir: dir}}}
	op := newUpdateOperation(server)
	state := op.snapshot()
	if state.State != PhaseFailed || !strings.Contains(state.Error, string(PhaseDownloading)) {
		t.Fatalf("recovery lost the interrupted phase: %+v", state)
	}
}

func TestUpdateNetworkStagesRespectOperationDeadline(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("整包更新目前仅支持 Windows")
	}
	releaseWithAsset := func(asset string) releaseProviderFunc {
		return func(context.Context, string) (githubRelease, error) {
			release := githubRelease{TagName: "v1"}
			release.Assets = append(release.Assets, struct {
				Name string `json:"name"`
				URL  string `json:"browser_download_url"`
			}{Name: "hawk-windows-x64.zip", URL: asset})
			return release, nil
		}
	}
	tests := []struct {
		name     string
		provider ReleaseProvider
		verifier Verifier
	}{
		{
			name: "release",
			provider: releaseProviderFunc(func(ctx context.Context, _ string) (githubRelease, error) {
				<-ctx.Done()
				return githubRelease{}, ctx.Err()
			}),
			verifier: shaVerifier{},
		},
	}
	download := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer download.Close()
	tests = append(tests, struct {
		name     string
		provider ReleaseProvider
		verifier Verifier
	}{name: "download", provider: releaseWithAsset(download.URL), verifier: shaVerifier{}})
	checksum := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".sha256") {
			<-r.Context().Done()
			return
		}
		_, _ = w.Write([]byte("zip-content"))
	}))
	defer checksum.Close()
	tests = append(tests, struct {
		name     string
		provider ReleaseProvider
		verifier Verifier
	}{name: "checksum", provider: releaseWithAsset(checksum.URL + "/hawk-windows-x64.zip"), verifier: shaVerifier{}})

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			op := &updateOperation{
				state: UpdateState{OperationID: "operation", State: PhaseChecking, Channel: "stable"},
				store: &memoryUpdateStore{}, provider: test.provider, verifier: test.verifier,
				timeout: 40 * time.Millisecond,
			}
			done := make(chan struct{})
			go func() {
				defer close(done)
				new(Server).runUpdate(op, "stable")
			}()
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("update ignored the operation deadline")
			}
			state := op.snapshot()
			if state.State != PhaseFailed || state.FinishedAt == 0 || !strings.Contains(state.Error, context.DeadlineExceeded.Error()) {
				t.Fatalf("deadline did not produce a terminal failure: %+v", state)
			}
		})
	}
}

func TestUpdateTransitionSaveFailureTerminatesOperation(t *testing.T) {
	op := &updateOperation{
		state: UpdateState{OperationID: "operation", State: PhaseChecking, Channel: "stable"},
		store: failingUpdateStore{},
	}
	if err := op.transition(PhaseDownloading, "v1", ""); err == nil {
		t.Fatal("transition succeeded despite the persistence failure")
	}
	state := op.snapshot()
	if state.State != PhaseFailed || state.FinishedAt == 0 || !strings.Contains(state.Error, "save failed") {
		t.Fatalf("transition left a non-terminal or unexplained state: %+v", state)
	}
}

func TestUpdateApplyRejectsUnknownFieldsAndTrailingData(t *testing.T) {
	for _, body := range []string{`{"channel":"stable","url":"untrusted"}`, `{"channel":"nightly"}{}`} {
		server := &Server{updateOp: &updateOperation{state: UpdateState{State: PhaseIdle}, store: failingUpdateStore{}}}
		w := httptest.NewRecorder()
		server.handleUpdateApply(w, httptest.NewRequest(http.MethodPost, "/api/v1/update/apply", strings.NewReader(body)))
		if w.Code != 400 {
			t.Errorf("body=%s code=%d", body, w.Code)
		}
	}
}

func TestUpdateApplyPersistsOperationAndRejectsDuplicate(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only")
	}
	release := make(chan struct{})
	store := &memoryUpdateStore{}
	op := &updateOperation{state: UpdateState{State: PhaseIdle}, store: store, provider: releaseProviderFunc(func(ctx context.Context, _ string) (githubRelease, error) {
		select {
		case <-release:
			return githubRelease{}, errors.New("test failure")
		case <-ctx.Done():
			return githubRelease{}, ctx.Err()
		}
	})}
	server := &Server{updateOp: op}
	apply := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		server.handleUpdateApply(w, httptest.NewRequest(http.MethodPost, "/api/v1/update/apply", strings.NewReader(`{"channel":"stable"}`)))
		return w
	}
	first, second := apply(), apply()
	saved, _ := store.Load()
	close(release)
	var response struct {
		Data UpdateState `json:"data"`
	}
	if first.Code != 202 || second.Code != 409 || json.Unmarshal(first.Body.Bytes(), &response) != nil || saved.OperationID == "" || response.Data != saved || saved.State != PhaseChecking {
		t.Fatalf("apply=%d duplicate=%d saved=%+v", first.Code, second.Code, saved)
	}
	deadline := time.Now().Add(time.Second)
	for op.snapshot().State != PhaseFailed && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	w := httptest.NewRecorder()
	server.handleUpdateStatus(w, httptest.NewRequest(http.MethodGet, "/api/v1/update/status", nil))
	if json.Unmarshal(w.Body.Bytes(), &response) != nil || response.Data.State != PhaseFailed || response.Data.OperationID != saved.OperationID || response.Data.FinishedAt == 0 {
		t.Fatal(w.Body.String())
	}
}

type captureUpdatePath struct{ path string }

func (c *captureUpdatePath) Execute(path string) error { c.path = path; return nil }

func TestUpdateHandoffKeepsVerifiedBytesIsolated(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only")
	}
	dir := t.TempDir()
	t.Setenv("TMP", dir)
	t.Setenv("TEMP", dir)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		content := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/"), ".sha256")
		if strings.HasSuffix(r.URL.Path, ".sha256") {
			fmt.Fprintf(w, "%x", sha256.Sum256([]byte(content)))
			return
		}
		_, _ = w.Write([]byte(content))
	}))
	defer srv.Close()
	run := func(content string) string {
		capture := &captureUpdatePath{}
		op := &updateOperation{state: UpdateState{State: PhaseChecking, OperationID: newOperationID()}, store: &memoryUpdateStore{}, verifier: shaVerifier{}, executor: capture, provider: releaseProviderFunc(func(context.Context, string) (githubRelease, error) {
			var rel githubRelease
			err := json.Unmarshal([]byte(fmt.Sprintf(`{"tag_name":"v1","assets":[{"name":"hawk-windows-x64.zip","browser_download_url":"%s/%s"}]}`, srv.URL, content)), &rel)
			return rel, err
		})}
		new(Server).runUpdate(op, "stable")
		if op.snapshot().State != PhaseStarted {
			t.Fatal(op.snapshot())
		}
		w := httptest.NewRecorder()
		server := &Server{updateOp: op}
		server.handleUpdateApply(w, httptest.NewRequest(http.MethodPost, "/api/v1/update/apply", strings.NewReader(`{"channel":"stable"}`)))
		if w.Code != 409 {
			t.Fatalf("active handoff allowed another installer: %d", w.Code)
		}
		return capture.path
	}
	first := run("first")
	second := run("second")
	data, err := os.ReadFile(first)
	if err != nil || first == second || string(data) != "first" {
		t.Fatalf("handoff overwritten: first=%s second=%s data=%s error=%v", first, second, data, err)
	}
}
