package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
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
