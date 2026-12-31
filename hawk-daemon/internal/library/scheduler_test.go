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
	_, err := s.Submit(Task{ID: "bg", Queue: QueueInteractive, Run: func(context.Context) error { <-gate; return nil }})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(10 * time.Millisecond)
	_, _ = s.Submit(Task{ID: "low", Queue: QueueInteractive, Priority: PriorityBackground, Run: func(context.Context) error { mu.Lock(); order = append(order, "low"); mu.Unlock(); return nil }})
	_, _ = s.Submit(Task{ID: "high", Queue: QueueInteractive, Priority: PriorityInteractive, Run: func(context.Context) error { mu.Lock(); order = append(order, "high"); mu.Unlock(); return nil }})
	close(gate)
	time.Sleep(30 * time.Millisecond)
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
