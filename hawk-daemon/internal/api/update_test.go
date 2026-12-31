package api

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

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
