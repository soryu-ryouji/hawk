package library

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSchedulerPriorityBoundedRetryAndMetrics(t *testing.T) {
	s := NewScheduler(2, 1)
	defer s.Close()
	var mu sync.Mutex
	order := []string{}
	gate := make(chan struct{})
	started := make(chan struct{})
	_, err := s.Submit(Task{ID: "bg", Queue: QueueInteractive, Run: func(context.Context) error { close(started); <-gate; return nil }})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	_, _ = s.Submit(Task{ID: "low", Queue: QueueInteractive, Priority: PriorityBackground, Run: func(context.Context) error { mu.Lock(); order = append(order, "low"); mu.Unlock(); return nil }})
	_, _ = s.Submit(Task{ID: "high", Queue: QueueInteractive, Priority: PriorityInteractive, Run: func(context.Context) error { mu.Lock(); order = append(order, "high"); mu.Unlock(); return nil }})
	_, full := s.Submit(Task{ID: "overflow", Queue: QueueInteractive, Run: func(context.Context) error { return nil }})
	close(gate)
	if full == nil {
		t.Fatal("queue exceeded capacity")
	}
	waitForCondition(t, time.Second, func() bool { return s.Metrics().Queues[QueueInteractive].Completed == 3 })
	mu.Lock()
	defer mu.Unlock()
	if len(order) != 2 || order[0] != "high" {
		t.Fatalf("priority order=%v", order)
	}
	m := s.Metrics().Queues[QueueInteractive]
	if m.Completed != 3 {
		t.Fatalf("metrics=%+v", m)
	}
}
func TestSchedulerPromotesQueuedTask(t *testing.T) {
	s := NewScheduler(4, 1)
	defer s.Close()
	started := make(chan struct{})
	gate := make(chan struct{})
	_, err := s.Submit(Task{ID: "blocker", Queue: QueueDerive, Run: func(context.Context) error {
		close(started)
		<-gate
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	var mu sync.Mutex
	order := []string{}
	run := func(id string) func(context.Context) error {
		return func(context.Context) error {
			mu.Lock()
			order = append(order, id)
			mu.Unlock()
			return nil
		}
	}
	_, _ = s.Submit(Task{ID: "promoted", Queue: QueueDerive, Run: run("promoted")})
	_, _ = s.Submit(Task{ID: "later", Queue: QueueDerive, Run: run("later")})
	if !s.Promote(QueueDerive, "promoted") {
		t.Fatal("queued task was not promoted")
	}
	close(gate)
	waitForCondition(t, time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(order) == 2
	})
	mu.Lock()
	defer mu.Unlock()
	if len(order) != 2 || order[0] != "promoted" {
		t.Fatalf("priority order = %v", order)
	}
}

func TestScheduledDeriveQueueRunsPromotedForceFollowup(t *testing.T) {
	s := NewScheduler(8, 1)
	defer s.Close()
	q := newDeriveQueue(8)
	started := make(chan struct{})
	release := make(chan struct{})
	var mu sync.Mutex
	var runs []deriveJob
	q.useScheduler(s, QueueDerive, "test", func(job deriveJob) {
		mu.Lock()
		runs = append(runs, job)
		first := len(runs) == 1
		mu.Unlock()
		if first {
			close(started)
			<-release
		}
	})
	if !q.enqueue("same", false, deriveBackground) {
		t.Fatal("initial derive job was rejected")
	}
	<-started
	if q.enqueue("same", false, deriveForeground) {
		t.Fatal("active non-force job was duplicated")
	}
	if !q.enqueue("same", true, deriveBackground) {
		t.Fatal("force followup was rejected")
	}
	if q.enqueue("same", true, deriveForeground) {
		t.Fatal("force followup was duplicated")
	}
	close(release)
	waitForCondition(t, time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(runs) == 2
	})
	mu.Lock()
	defer mu.Unlock()
	if runs[0].Force || !runs[1].Force || runs[1].priority != deriveForeground {
		t.Fatalf("scheduled derive jobs = %+v", runs)
	}
	if pending, active := q.stats(); pending != 0 || active != 0 {
		t.Fatalf("scheduled derive queue did not drain: %d %d", pending, active)
	}
}

func TestProductionWorkUsesSchedulerQueues(t *testing.T) {
	lib := openTestLibrary(t)
	const imageHash = "1111111111111111"
	addImageItemForTest(t, lib, imageHash, "photo.png")
	addVideoForTest(t, lib, "clip.mp4")
	lib.Media = &fakeMediaProcessor{available: true}
	lib.RefreshThumbnail(imageHash)
	lib.RefreshThumbnail("0123456789abcdef")
	lib.startDeriveWorkers()
	waitForCondition(t, 5*time.Second, func() bool {
		metrics := lib.SchedulerMetrics().Queues
		return metrics[QueueDerive].Completed >= 1 && metrics[QueueMedia].Completed >= 1
	})
	lib.RequestScan(true)
	waitForCondition(t, 5*time.Second, func() bool {
		return lib.SchedulerMetrics().Queues[QueueIndex].Completed >= 1
	})
	if !lib.scheduleDerivedMaintenance() {
		t.Fatal("maintenance was not accepted by the scheduler")
	}
	waitForCondition(t, 5*time.Second, func() bool {
		return lib.SchedulerMetrics().Queues[QueueMaintenance].Completed >= 1
	})
	if stats := lib.ThumbnailStats(); stats.Pending != 0 || stats.Active != 0 {
		t.Fatalf("derive queues did not drain: %+v", stats)
	}
}

func TestSchedulerCloseCancelsQueued(t *testing.T) {
	s := NewScheduler(4, 1)
	_, _ = s.Submit(Task{ID: "x", Queue: QueueMaintenance, Run: func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }})
	s.Close()
}

func TestSchedulerCancelRemovesQueuedTasks(t *testing.T) {
	s := NewScheduler(16, 1)
	defer s.Close()
	started := make(chan struct{})
	gate := make(chan struct{})
	_, err := s.Submit(Task{ID: "blocker", Queue: QueueInteractive, Run: func(ctx context.Context) error {
		close(started)
		select {
		case <-gate:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	var runs atomic.Int32
	const count = 8
	for i := 0; i < count; i++ {
		id := fmt.Sprintf("cancel-%d", i)
		cancel, err := s.Submit(Task{ID: id, Queue: QueueInteractive, Run: func(ctx context.Context) error {
			runs.Add(1)
			return ctx.Err()
		}})
		if err != nil {
			t.Fatal(err)
		}
		if i%2 == 0 {
			if !s.Cancel(QueueInteractive, id) {
				t.Fatalf("Scheduler.Cancel(%s) failed", id)
			}
		} else {
			cancel()
		}
	}
	queue := s.queues[QueueInteractive]
	queue.mu.Lock()
	queued := len(queue.high) + len(queue.low) + len(queue.byID)
	queue.mu.Unlock()
	if queued != 0 {
		t.Fatalf("cancelled tasks remain queued: %d", queued)
	}
	close(gate)
	s.Close()
	metrics := s.Metrics().Queues[QueueInteractive]
	if runs.Load() != 0 || metrics.Cancelled != count || metrics.Completed != 1 || metrics.Pending != 0 {
		t.Fatalf("runs=%d metrics=%+v", runs.Load(), metrics)
	}
}

func TestSchedulerRejectsDuplicateActiveID(t *testing.T) {
	s := NewScheduler(2, 1)
	defer s.Close()
	started := make(chan struct{})
	_, err := s.Submit(Task{ID: "duplicate", Queue: QueueInteractive, Run: func(ctx context.Context) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	}})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	if _, err := s.Submit(Task{ID: "duplicate", Queue: QueueInteractive, Run: func(context.Context) error { return nil }}); err == nil {
		t.Fatal("an active task ID was accepted for a second submission")
	}
}

func TestSchedulerConcurrentCloseWaitsForWorkers(t *testing.T) {
	s := NewScheduler(2, 1)
	started := make(chan struct{})
	release := make(chan struct{})
	_, err := s.Submit(Task{ID: "active", Queue: QueueMaintenance, Run: func(ctx context.Context) error {
		close(started)
		<-ctx.Done()
		<-release
		return ctx.Err()
	}})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	first := make(chan struct{})
	second := make(chan struct{})
	secondStarted := make(chan struct{})
	go func() { s.Close(); close(first) }()
	go func() { close(secondStarted); s.Close(); close(second) }()
	<-secondStarted
	early := false
	select {
	case <-second:
		early = true
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	for _, done := range []chan struct{}{first, second} {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("concurrent Close did not finish")
		}
	}
	if early {
		t.Fatal("concurrent Close returned before the active worker stopped")
	}
}

func TestSchedulerCloseDoesNotRetryActiveTask(t *testing.T) {
	s := NewScheduler(2, 1)
	defer s.Close()
	started := make(chan struct{})
	_, err := s.Submit(Task{ID: "retry", Queue: QueueMaintenance, MaxRetries: 3, Run: func(ctx context.Context) error {
		close(started)
		<-ctx.Done()
		return errors.New("task stopped during close")
	}})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	s.Close()
	metrics := s.Metrics().Queues[QueueMaintenance]
	if metrics.Pending != 0 || metrics.Active != 0 || metrics.Retried != 0 || metrics.Cancelled != 1 {
		t.Fatalf("close left retry state: %+v", metrics)
	}
}

func TestWriteMuWaitMetricsContention(t *testing.T) {
	s := NewScheduler(2, 1)
	defer s.Close()
	l := &Library{scheduler: s}
	l.writeMu.Lock()
	done := make(chan struct{})
	go func() { l.lockWrite("test.contention"); l.unlockWrite(); close(done) }()
	time.Sleep(20 * time.Millisecond)
	l.writeMu.Unlock()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("lock wait did not finish")
	}
	m := l.SchedulerMetrics()
	if m.WriteMuWaits < 1 {
		t.Fatalf("waits=%d", m.WriteMuWaits)
	}
	if m.WriteMuWaitMS < 10 {
		t.Fatalf("wait_ms=%d", m.WriteMuWaitMS)
	}
	operation := m.WriteOperations["test.contention"]
	if operation.Waits != 1 || operation.Holds != 1 || operation.WaitUS < 10_000 {
		t.Fatalf("attributed metrics=%+v", operation)
	}
}

func TestSchedulerOldCancelDoesNotCancelReusedID(t *testing.T) {
	s := NewScheduler(2, 1)
	defer s.Close()
	started := make(chan struct{})
	_, err := s.Submit(Task{ID: "block", Queue: QueueIndex, Run: func(ctx context.Context) error { close(started); <-ctx.Done(); return ctx.Err() }})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	task := Task{ID: "same", Queue: QueueIndex, Run: func(context.Context) error { return nil }}
	cancel, err := s.Submit(task)
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	if _, err = s.Submit(task); err != nil {
		t.Fatal(err)
	}
	cancel()
	if m := s.Metrics().Queues[QueueIndex]; m.Pending != 1 || m.Cancelled != 1 {
		t.Fatalf("old handle cancelled a different submission: %+v", m)
	}
}

func TestLibraryCloseWithQueuedScan(t *testing.T) {
	lib := openTestLibrary(t)
	started := make(chan struct{})
	_, err := lib.scheduler.Submit(Task{ID: "busy-index", Queue: QueueIndex, Run: func(ctx context.Context) error { close(started); <-ctx.Done(); return ctx.Err() }})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	lib.RequestScan(true)
	if lib.SchedulerMetrics().Queues[QueueIndex].Pending != 1 {
		t.Fatal("scan not queued")
	}
	done := make(chan struct{})
	go func() { lib.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Close waited for a discarded scan")
	}
}

func TestSchedulerRetryHonorsQueueCapacity(t *testing.T) {
	s := NewScheduler(1, 1)
	defer s.Close()
	var attempts atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	_, err := s.Submit(Task{ID: "retry", Queue: QueueIndex, MaxRetries: 1, Run: func(ctx context.Context) error {
		if attempts.Add(1) == 1 {
			close(started)
			<-release
		}
		return errors.New("temporary failure")
	}})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	_, err = s.Submit(Task{ID: "next", Queue: QueueIndex, Run: func(context.Context) error { return nil }})
	close(release)
	if err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, time.Second, func() bool { m := s.Metrics().Queues[QueueIndex]; return m.Completed == 1 && m.Failed == 1 })
	if attempts.Load() != 1 || s.Metrics().Queues[QueueIndex].Retried != 0 {
		t.Fatal("retried into a full queue")
	}
}
