package library

import (
	"context"
	"fmt"
	"sync"
)

// 派生任务队列容量，与旧实现的有界 channel 保持一致。
const deriveQueueCapacity = 4096

// derivePriority 数值越大，worker 越先取出。
type derivePriority uint8

const (
	deriveBackground derivePriority = iota
	deriveForeground
)

type deriveJob struct {
	Hash     string
	Force    bool
	priority derivePriority
	id       string
	cancel   context.CancelFunc
}

// deriveQueue 是带优先级的派生任务队列。
//
// 同一 hash 最多只有一个排队任务和一个正在运行的任务：
//   - 排队任务再次入队时去重；非 force 请求只可能提升优先级，force 请求会把任务升级为强制重建；
//   - 正在运行的任务不取消、不重复；期间收到 force 请求时登记一个跟进任务，等当前任务结束后再执行。
//
// worker 始终先取前台任务。后台任务被 HTTP 请求命中时提升到前台。
// 队列容量按排队条目（含等待当前任务结束的 force 跟进）计算；满容量时，
// 前台请求和 force 请求会淘汰最新排队的非 force 后台任务，避免用户请求或显式刷新被扫描积压挤掉；
// 已排队的 force 任务受保护，不会被静默淘汰。
type deriveQueue struct {
	mu         sync.Mutex
	cond       *sync.Cond
	foreground []*deriveJob
	background []*deriveJob
	pending    map[string]*deriveJob
	followups  map[string]*deriveJob
	active     map[string]struct{}
	activeN    int
	capacity   int
	closed     bool

	scheduler *Scheduler
	queueKind QueueKind
	prefix    string
	run       func(deriveJob)
	byID      map[string]*deriveJob
	sequence  uint64
}

func newDeriveQueue(capacity int) *deriveQueue {
	if capacity < 1 {
		capacity = 1
	}
	q := &deriveQueue{
		pending:   map[string]*deriveJob{},
		followups: map[string]*deriveJob{},
		active:    map[string]struct{}{},
		byID:      map[string]*deriveJob{},
		capacity:  capacity,
	}
	q.cond = sync.NewCond(&q.mu)
	return q
}

// enqueue 请求派生 hash。返回 true 表示新增了一个待处理条目；
// 去重、升级与优先级提升返回 false。
func (q *deriveQueue) enqueue(hash string, force bool, priority derivePriority) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return false
	}
	if job, ok := q.pending[hash]; ok {
		if force {
			job.Force = true
		}
		if priority == deriveForeground {
			q.promoteLocked(job)
		}
		return false
	}
	if _, running := q.active[hash]; running {
		if job, ok := q.followups[hash]; ok {
			if force {
				job.Force = true
			}
			if priority == deriveForeground {
				job.priority = deriveForeground
			}
			return false
		}
		if !force {
			// 已开始的共享派生任务不取消也不重复；它完成后会写入同一份缓存。
			return false
		}
		if !q.reserveLocked(true) {
			return false
		}
		q.followups[hash] = &deriveJob{Hash: hash, Force: true, priority: priority}
		return true
	}
	if !q.reserveLocked(force || priority == deriveForeground) {
		return false
	}
	job := &deriveJob{Hash: hash, Force: force, priority: priority}
	q.appendLocked(job)
	if !q.scheduleLocked(job) {
		q.removePendingLocked(job)
		return false
	}
	q.cond.Broadcast()
	return true
}

// reserveLocked 为待处理条目预留容量。满容量时只有允许淘汰的请求才能挤掉一个后台任务，
// 且只淘汰最新的非 force 任务；force 任务受保护。
func (q *deriveQueue) reserveLocked(mayEvict bool) bool {
	if len(q.pending)+len(q.followups) < q.capacity {
		return true
	}
	if !mayEvict {
		return false
	}
	for i := len(q.background) - 1; i >= 0; i-- {
		victim := q.background[i]
		if victim.Force {
			continue
		}
		q.background = append(q.background[:i], q.background[i+1:]...)
		delete(q.pending, victim.Hash)
		if victim.id != "" {
			delete(q.byID, victim.id)
		}
		if victim.cancel != nil {
			victim.cancel()
		}
		return true
	}
	return false
}

func (q *deriveQueue) appendLocked(job *deriveJob) {
	if job.priority == deriveForeground {
		q.foreground = append(q.foreground, job)
	} else {
		q.background = append(q.background, job)
	}
	q.pending[job.Hash] = job
}

func (q *deriveQueue) promoteLocked(job *deriveJob) {
	if job.priority == deriveForeground {
		return
	}
	job.priority = deriveForeground
	for i, candidate := range q.background {
		if candidate == job {
			q.background = append(q.background[:i], q.background[i+1:]...)
			break
		}
	}
	q.foreground = append(q.foreground, job)
	if q.scheduler != nil && job.id != "" {
		q.scheduler.Promote(q.queueKind, job.id)
	}
}

// promote 把已有排队任务或 force 跟进提升到前台；不创建新任务。
func (q *deriveQueue) promote(hash string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return false
	}
	if job, ok := q.pending[hash]; ok {
		q.promoteLocked(job)
		return true
	}
	if job, ok := q.followups[hash]; ok {
		job.priority = deriveForeground
		return true
	}
	return false
}

// dequeue 阻塞等待下一个任务，始终先取前台队列。队列关闭后返回 false。
func (q *deriveQueue) dequeue() (deriveJob, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for !q.closed && len(q.foreground) == 0 && len(q.background) == 0 {
		q.cond.Wait()
	}
	if q.closed {
		return deriveJob{}, false
	}
	var job *deriveJob
	if len(q.foreground) > 0 {
		job = q.foreground[0]
		q.foreground = q.foreground[1:]
	} else {
		job = q.background[0]
		q.background = q.background[1:]
	}
	delete(q.pending, job.Hash)
	if job.id != "" {
		delete(q.byID, job.id)
	}
	q.active[job.Hash] = struct{}{}
	q.activeN++
	return *job, true
}

// finish 结束 hash 当前运行任务；若期间有 force 请求，把跟进任务排回队列。
func (q *deriveQueue) finish(hash string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if _, ok := q.active[hash]; !ok {
		return
	}
	delete(q.active, hash)
	q.activeN--
	if q.closed {
		return
	}
	if job, ok := q.followups[hash]; ok {
		delete(q.followups, hash)
		q.appendLocked(job)
		if !q.scheduleLocked(job) {
			q.removePendingLocked(job)
		}
		q.cond.Broadcast()
	}
}

// close 丢弃待处理任务并唤醒所有 worker；已开始的任务由调用方等待 finish。
func (q *deriveQueue) close() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return
	}
	q.closed = true
	for _, job := range q.pending {
		if job.cancel != nil {
			job.cancel()
		}
	}
	for _, job := range q.followups {
		if job.cancel != nil {
			job.cancel()
		}
	}
	q.byID = map[string]*deriveJob{}
	q.foreground = nil
	q.background = nil
	q.pending = map[string]*deriveJob{}
	q.followups = map[string]*deriveJob{}
	q.cond.Broadcast()
}

func (q *deriveQueue) removePendingLocked(job *deriveJob) {
	delete(q.pending, job.Hash)
	if job.id != "" {
		delete(q.byID, job.id)
	}
	for i, candidate := range q.foreground {
		if candidate == job {
			q.foreground = append(q.foreground[:i], q.foreground[i+1:]...)
			break
		}
	}
	for i, candidate := range q.background {
		if candidate == job {
			q.background = append(q.background[:i], q.background[i+1:]...)
			break
		}
	}
}

// useScheduler 将既有队列接入生产 Scheduler；接入前的排队任务保持原优先级。
func (q *deriveQueue) useScheduler(scheduler *Scheduler, kind QueueKind, prefix string, run func(deriveJob)) {
	if scheduler == nil {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.scheduler != nil || q.closed {
		return
	}
	q.scheduler = scheduler
	q.queueKind = kind
	q.prefix = prefix
	q.run = run
	jobs := append(append([]*deriveJob{}, q.foreground...), q.background...)
	for _, job := range jobs {
		if !q.scheduleLocked(job) {
			q.removePendingLocked(job)
		}
	}
}

func (q *deriveQueue) scheduleLocked(job *deriveJob) bool {
	if q.scheduler == nil || job.id != "" {
		return true
	}
	q.sequence++
	job.id = fmt.Sprintf("%s:%s:%d", q.prefix, job.Hash, q.sequence)
	q.byID[job.id] = job
	priority := PriorityBackground
	if job.priority == deriveForeground {
		priority = PriorityInteractive
	}
	cancel, err := q.scheduler.Submit(Task{ID: job.id, Queue: q.queueKind, Priority: priority, Run: func(ctx context.Context) error {
		return q.runScheduled(ctx, job.id)
	}})
	if err != nil {
		delete(q.byID, job.id)
		job.id = ""
		return false
	}
	job.cancel = cancel
	return true
}

func (q *deriveQueue) runScheduled(ctx context.Context, id string) error {
	q.mu.Lock()
	job, ok := q.byID[id]
	if !ok || q.closed || q.pending[job.Hash] != job {
		q.mu.Unlock()
		return ctx.Err()
	}
	q.removePendingLocked(job)
	q.active[job.Hash] = struct{}{}
	q.activeN++
	run := q.run
	q.mu.Unlock()
	if run != nil {
		run(*job)
	}
	q.finish(job.Hash)
	return ctx.Err()
}

func (q *deriveQueue) stats() (pending, active int) {
	pending, active, _ = q.snapshot()
	return pending, active
}

// snapshot 在同一队列锁内复制计数与 active hash，调用方不得持锁访问索引。
func (q *deriveQueue) snapshot() (pending, active int, activeHashes []string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	activeHashes = make([]string, 0, len(q.active))
	for hash := range q.active {
		activeHashes = append(activeHashes, hash)
	}
	return len(q.pending) + len(q.followups), q.activeN, activeHashes
}
