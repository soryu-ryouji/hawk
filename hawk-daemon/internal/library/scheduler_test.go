package library

import (
	"context"
	"sync"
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
