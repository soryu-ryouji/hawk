package library

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"time"
)

// QueueKind identifies one of the daemon's bounded work queues.
type QueueKind string

const (
	QueueInteractive QueueKind = "interactive"
	QueueIndex       QueueKind = "index"
	QueueDerive      QueueKind = "derive"
	QueueMedia       QueueKind = "media"
	QueueMaintenance QueueKind = "maintenance"
)

// TaskPriority controls dispatch order inside a queue.
type TaskPriority uint8

const (
	PriorityBackground TaskPriority = iota
	PriorityInteractive
)

// Task is a cancellable unit of daemon work.
type Task struct {
	ID         string
	Queue      QueueKind
	Priority   TaskPriority
	MaxRetries int
	Run        func(context.Context) error
}
type QueueMetrics struct {
	Pending   int    `json:"pending"`
	Active    int    `json:"active"`
	Completed uint64 `json:"completed"`
	Failed    uint64 `json:"failed"`
	Cancelled uint64 `json:"cancelled"`
	Retried   uint64 `json:"retried"`
	Capacity  int    `json:"capacity"`
}
type WriteLockMetrics struct {
	Waits     uint64 `json:"waits"`
	WaitUS    uint64 `json:"wait_us"`
	Holds     uint64 `json:"holds"`
	HoldUS    uint64 `json:"hold_us"`
	MaxHoldUS uint64 `json:"max_hold_us"`
}

type SchedulerMetrics struct {
	Queues             map[QueueKind]QueueMetrics          `json:"queues"`
	WriteMuWaits       uint64                              `json:"write_mu_waits"`
	WriteMuWaitMS      uint64                              `json:"write_mu_wait_ms"`
	WriteOperations    map[string]WriteLockMetrics         `json:"write_operations"`
	SQLiteTransactions map[string]SQLiteTransactionMetrics `json:"sqlite_transactions"`
}
type workItem struct {
	task     Task
	ctx      context.Context
	cancel   context.CancelFunc
	attempts int
}
type workQueue struct {
	mu                sync.Mutex
	cond              *sync.Cond
	high, low         []*workItem
	byID              map[string]*workItem
	active            int
	activeItems       map[string]*workItem
	capacity, workers int
	closed            bool
	metrics           QueueMetrics
	wg                sync.WaitGroup
}

func newWorkQueue(capacity, workers int) *workQueue {
	if capacity < 1 {
		capacity = 1
	}
	if workers < 1 {
		workers = 1
	}
	q := &workQueue{capacity: capacity, workers: workers, byID: map[string]*workItem{}, activeItems: map[string]*workItem{}}
	q.cond = sync.NewCond(&q.mu)
	q.metrics.Capacity = capacity
	return q
}
func (q *workQueue) enqueue(w *workItem) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return context.Canceled
	}
	if len(q.byID) >= q.capacity {
		return errors.New("task queue is full")
	}
	if _, ok := q.byID[w.task.ID]; ok {
		return errors.New("task already queued")
	}
	if _, ok := q.activeItems[w.task.ID]; ok {
		return errors.New("task already active")
	}
	q.byID[w.task.ID] = w
	if w.task.Priority == PriorityInteractive {
		q.high = append(q.high, w)
	} else {
		q.low = append(q.low, w)
	}
	q.cond.Signal()
	return nil
}
func removeQueued(items []*workItem, target *workItem) []*workItem {
	for i, item := range items {
		if item == target {
			copy(items[i:], items[i+1:])
			items[len(items)-1] = nil
			return items[:len(items)-1]
		}
	}
	return items
}
func (q *workQueue) pop() *workItem {
	q.mu.Lock()
	defer q.mu.Unlock()
	for !q.closed && len(q.high) == 0 && len(q.low) == 0 {
		q.cond.Wait()
	}
	if q.closed {
		return nil
	}
	var w *workItem
	if len(q.high) > 0 {
		w = q.high[0]
		q.high = q.high[1:]
	} else {
		w = q.low[0]
		q.low = q.low[1:]
	}
	delete(q.byID, w.task.ID)
	q.active++
	q.activeItems[w.task.ID] = w
	return w
}
func (q *workQueue) run() {
	defer q.wg.Done()
	for {
		w := q.pop()
		if w == nil {
			return
		}
		err := w.ctx.Err()
		if err == nil {
			err = w.task.Run(w.ctx)
		}
		q.mu.Lock()
		q.active--
		delete(q.activeItems, w.task.ID)
		if err == nil {
			q.metrics.Completed++
		} else if errors.Is(err, context.Canceled) || w.ctx.Err() != nil {
			q.metrics.Cancelled++
		} else if !q.closed && len(q.byID) < q.capacity && w.attempts < w.task.MaxRetries {
			w.attempts++
			q.metrics.Retried++
			q.byID[w.task.ID] = w
			if w.task.Priority == PriorityInteractive {
				q.high = append(q.high, w)
			} else {
				q.low = append(q.low, w)
			}
			q.cond.Signal()
			q.mu.Unlock()
			continue
		} else {
			q.metrics.Failed++
		}
		w.cancel()
		q.mu.Unlock()
	}
}
func (q *workQueue) start() {
	q.wg.Add(q.workers)
	for i := 0; i < q.workers; i++ {
		go q.run()
	}
}
func (q *workQueue) promote(id string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	w, ok := q.byID[id]
	if !ok || w.task.Priority == PriorityInteractive {
		return false
	}
	q.low = removeQueued(q.low, w)
	q.high = append(q.high, w)
	w.task.Priority = PriorityInteractive
	return true
}

// expected 非空时，旧取消句柄不能影响后来复用同一 ID 的任务。
func (q *workQueue) cancel(id string, expected *workItem) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if w, ok := q.byID[id]; ok && (expected == nil || expected == w) {
		w.cancel()
		delete(q.byID, id)
		if w.task.Priority == PriorityInteractive {
			q.high = removeQueued(q.high, w)
		} else {
			q.low = removeQueued(q.low, w)
		}
		q.metrics.Cancelled++
		return true
	}
	if w, ok := q.activeItems[id]; ok && (expected == nil || expected == w) {
		w.cancel()
		return true
	}
	return false
}
func (q *workQueue) stop() {
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return
	}
	q.closed = true
	for _, w := range q.byID {
		w.cancel()
		q.metrics.Cancelled++
	}
	for _, w := range q.activeItems {
		w.cancel()
	}
	q.byID = map[string]*workItem{}
	q.high = nil
	q.low = nil
	q.cond.Broadcast()
	q.mu.Unlock()
}
func (q *workQueue) snapshot() QueueMetrics {
	q.mu.Lock()
	defer q.mu.Unlock()
	m := q.metrics
	m.Pending = len(q.byID)
	m.Active = q.active
	return m
}

// Scheduler dispatches bounded queues with independent worker limits.
type Scheduler struct {
	ctx           context.Context
	queues        map[QueueKind]*workQueue
	mu            sync.RWMutex
	closed        bool
	closeOnce     sync.Once
	closeDone     chan struct{}
	writeMuWaits  atomic.Uint64
	writeMuWaitMS atomic.Uint64
	writeOps      map[string]WriteLockMetrics
}

type queueSettings struct {
	capacity int
	workers  int
}

func newScheduler(ctx context.Context, settings map[QueueKind]queueSettings) *Scheduler {
	s := &Scheduler{ctx: ctx, queues: map[QueueKind]*workQueue{}, closeDone: make(chan struct{}), writeOps: map[string]WriteLockMetrics{}}
	for kind, setting := range settings {
		s.queues[kind] = newWorkQueue(setting.capacity, setting.workers)
	}
	for _, q := range s.queues {
		q.start()
	}
	return s
}

func NewScheduler(capacity, workers int) *Scheduler {
	return newScheduler(context.Background(), map[QueueKind]queueSettings{
		QueueInteractive: {capacity: capacity, workers: workers},
		QueueIndex:       {capacity: capacity, workers: workers},
		QueueDerive:      {capacity: capacity, workers: workers},
		QueueMedia:       {capacity: capacity, workers: workers},
		QueueMaintenance: {capacity: capacity, workers: workers},
	})
}

func newLibraryScheduler(ctx context.Context, imageWorkers, videoWorkers int) *Scheduler {
	return newScheduler(ctx, map[QueueKind]queueSettings{
		QueueInteractive: {capacity: 256, workers: 1},
		QueueIndex:       {capacity: 256, workers: 1},
		QueueDerive:      {capacity: deriveQueueCapacity, workers: imageWorkers},
		QueueMedia:       {capacity: deriveQueueCapacity, workers: videoWorkers},
		QueueMaintenance: {capacity: 256, workers: 1},
	})
}
func (s *Scheduler) Submit(t Task) (context.CancelFunc, error) {
	w, err := s.submit(t)
	if err != nil {
		return nil, err
	}
	q := s.queues[t.Queue]
	return func() { q.cancel(w.task.ID, w) }, nil
}

// 合并请求的调用方需要识别已被取消、不会再被 worker 取出的任务。
func (s *Scheduler) submit(t Task) (*workItem, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed || s.ctx.Err() != nil {
		return nil, context.Canceled
	}
	if t.Run == nil {
		return nil, errors.New("task runner is nil")
	}
	q, ok := s.queues[t.Queue]
	if !ok {
		return nil, errors.New("unknown task queue")
	}
	ctx, cancel := context.WithCancel(s.ctx)
	w := &workItem{task: t, ctx: ctx, cancel: cancel}
	if err := q.enqueue(w); err != nil {
		cancel()
		return nil, err
	}
	return w, nil
}
func (s *Scheduler) Promote(queue QueueKind, id string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	q := s.queues[queue]
	return q != nil && q.promote(id)
}
func (s *Scheduler) Cancel(queue QueueKind, id string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	q := s.queues[queue]
	return q != nil && q.cancel(id, nil)
}
func (s *Scheduler) Metrics() SchedulerMetrics {
	s.mu.RLock()
	defer s.mu.RUnlock()
	m := SchedulerMetrics{
		Queues: map[QueueKind]QueueMetrics{}, WriteMuWaits: s.writeMuWaits.Load(), WriteMuWaitMS: s.writeMuWaitMS.Load(),
		WriteOperations: map[string]WriteLockMetrics{}, SQLiteTransactions: map[string]SQLiteTransactionMetrics{},
	}
	for operation, metrics := range s.writeOps {
		m.WriteOperations[operation] = metrics
	}
	for k, q := range s.queues {
		m.Queues[k] = q.snapshot()
	}
	return m
}
func (s *Scheduler) Close() {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		s.mu.Unlock()
		// 先通知所有队列取消，再等待收尾，避免一个队列阻塞其他队列的取消。
		for _, q := range s.queues {
			q.stop()
		}
		for _, q := range s.queues {
			q.wg.Wait()
		}
		close(s.closeDone)
	})
	<-s.closeDone
}
func (s *Scheduler) ObserveWriteMuWait(operation string, d time.Duration) {
	s.writeMuWaits.Add(1)
	if d > 0 {
		s.writeMuWaitMS.Add(uint64(d / time.Millisecond))
	}
	s.mu.Lock()
	metrics := s.writeOps[operation]
	metrics.Waits++
	if d > 0 {
		metrics.WaitUS += uint64(d.Microseconds())
	}
	s.writeOps[operation] = metrics
	s.mu.Unlock()
}

func (s *Scheduler) ObserveWriteMuHold(operation string, d time.Duration) {
	s.mu.Lock()
	metrics := s.writeOps[operation]
	metrics.Holds++
	if d > 0 {
		microseconds := uint64(d.Microseconds())
		metrics.HoldUS += microseconds
		metrics.MaxHoldUS = max(metrics.MaxHoldUS, microseconds)
	}
	s.writeOps[operation] = metrics
	s.mu.Unlock()
}
