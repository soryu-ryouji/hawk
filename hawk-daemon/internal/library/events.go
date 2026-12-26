package library

import (
	"encoding/json"
	"path"
	"sync"
	"sync/atomic"
	"time"
)

// SSE 事件名常量（持久契约，客户端按名称解析）。
const (
	EventItemAdded          = "item.added"
	EventItemsAdded         = "items.added"
	EventItemUpdated        = "item.updated"
	EventItemInvalidated    = "item.invalidated"
	EventItemsUpdated       = "items.updated"
	EventItemTrashed        = "item.trashed"
	EventItemRestored       = "item.restored"
	EventItemRemoved        = "item.removed"
	EventFolderChanged      = "folder.changed"
	EventLibraryUpdated     = "library.updated"
	EventGlobalFilterChange = "global_filter.changed"
	EventLocksChanged       = "locks.changed"
	EventLanAccessChanged   = "lan.access.changed"
	EventTaskProgress       = "task.progress"
)

// Event 是一条已序列化的 SSE 事件。
type Event struct {
	Name string
	Data []byte
}

type subscriber struct {
	ch chan Event
}

// EventBus 是进程内 SSE 广播总线。订阅者积压超过缓冲即断开，客户端重连后全量对齐。
type EventBus struct {
	mu     sync.Mutex
	nextID uint64
	subs   map[uint64]*subscriber
	lagged atomic.Uint64
}

func NewEventBus() *EventBus {
	return &EventBus{subs: map[uint64]*subscriber{}}
}

func (b *EventBus) Subscribe() (uint64, <-chan Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.nextID++
	id := b.nextID
	sub := &subscriber{ch: make(chan Event, 1024)}
	b.subs[id] = sub
	return id, sub.ch
}

func (b *EventBus) Unsubscribe(id uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if sub, ok := b.subs[id]; ok {
		delete(b.subs, id)
		close(sub.ch)
	}
}

// Publish 序列化并广播；序列化失败时丢弃该事件。
func (b *EventBus) Publish(name string, payload any) {
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	b.PublishRaw(name, data)
}

func (b *EventBus) PublishRaw(name string, data []byte) {
	event := Event{Name: name, Data: data}
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, sub := range b.subs {
		select {
		case sub.ch <- event:
		default:
			// 消费跟不上：断开该订阅，客户端重连后全量对齐。
			delete(b.subs, id)
			close(sub.ch)
			b.lagged.Add(1)
		}
	}
}

func (b *EventBus) Lagged() uint64 { return b.lagged.Load() }

func (b *EventBus) SubscriberCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.subs)
}

// TaskProgress 是 task.progress 的后台任务进度快照。
type TaskProgress struct {
	Task            string               `json:"task"`
	Pending         int                  `json:"pending"`
	Active          int                  `json:"active"`
	ActiveResources []TaskActiveResource `json:"active_resources"`
	Phase           string               `json:"phase,omitempty"`
	Processed       int                  `json:"processed,omitempty"`
	Total           int                  `json:"total,omitempty"`
}

// TaskActiveResource 是一个正在执行的派生任务；Path 为库内相对显示路径，不含宿主绝对路径。
type TaskActiveResource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Path string `json:"path"`
}

// TaskResourceFromDTO 按当前 DTO 重建资源信息，避免事件排队期间的旧路径随帧泄露。
func TaskResourceFromDTO(dto ItemDTO) TaskActiveResource {
	return TaskActiveResource{ID: dto.ID, Name: path.Base(dto.Path), Path: dto.Path}
}

type taskProgressRequest struct {
	task      string
	phase     string
	processed int
	total     int
}

type taskProgressState struct {
	last       time.Time
	timer      *time.Timer
	generation uint64
	latest     taskProgressRequest
}

const folderChangedInterval = 200 * time.Millisecond

// PublishFolderChanged 广播目录结构失效信号。目录树的批量增删会逐个子目录产生事件，
// 首条立即广播、窗口内后续合并为一次尾随广播，避免客户端收到事件风暴。
func (l *Library) PublishFolderChanged() {
	l.folderNotifyMu.Lock()
	if l.folderNotifyTimer != nil {
		l.folderNotifyPending = true
		l.folderNotifyMu.Unlock()
		return
	}
	l.folderNotifyTimer = time.AfterFunc(folderChangedInterval, l.flushFolderChanged)
	l.folderNotifyMu.Unlock()
	l.publishFolderChangedNow()
}

func (l *Library) flushFolderChanged() {
	l.folderNotifyMu.Lock()
	if l.folderNotifyTimer == nil {
		l.folderNotifyMu.Unlock()
		return
	}
	if !l.folderNotifyPending {
		l.folderNotifyTimer = nil
		l.folderNotifyMu.Unlock()
		return
	}
	l.folderNotifyPending = false
	l.folderNotifyTimer.Reset(folderChangedInterval)
	l.folderNotifyMu.Unlock()
	l.publishFolderChangedNow()
}

func (l *Library) publishFolderChangedNow() {
	l.Bus.Publish(EventFolderChanged, map[string]string{"reason": "external"})
}

func (l *Library) stopFolderChanged() {
	l.folderNotifyMu.Lock()
	if l.folderNotifyTimer != nil {
		l.folderNotifyTimer.Stop()
		l.folderNotifyTimer = nil
	}
	l.folderNotifyPending = false
	l.folderNotifyMu.Unlock()
}

// PublishTaskProgress 按任务以 leading+trailing 合并进度帧，保证最后一次状态与归零帧最终送达。
func (l *Library) PublishTaskProgress(task string, phase string, processed, total int) {
	now := time.Now()
	request := taskProgressRequest{task: task, phase: phase, processed: processed, total: total}
	l.taskMu.Lock()
	if l.taskStopped {
		l.taskMu.Unlock()
		return
	}
	if l.taskProgress == nil {
		l.taskProgress = make(map[string]*taskProgressState)
	}
	state := l.taskProgress[task]
	if state == nil {
		state = &taskProgressState{}
		l.taskProgress[task] = state
	}
	state.latest = request
	elapsed := now.Sub(state.last)
	if state.last.IsZero() || elapsed >= 500*time.Millisecond {
		state.last = now
		state.generation++
		if state.timer != nil {
			state.timer.Stop()
			state.timer = nil
		}
		l.publishTaskProgressLocked(request)
		l.taskMu.Unlock()
		return
	}
	if state.timer == nil {
		state.generation++
		generation := state.generation
		state.timer = time.AfterFunc(500*time.Millisecond-elapsed, func() {
			l.flushTaskProgress(task, generation)
		})
	}
	l.taskMu.Unlock()
}

func (l *Library) flushTaskProgress(task string, generation uint64) {
	l.taskMu.Lock()
	defer l.taskMu.Unlock()
	if l.taskStopped {
		return
	}
	state := l.taskProgress[task]
	if state == nil || state.timer == nil || state.generation != generation {
		return
	}
	state.timer = nil
	state.last = time.Now()
	l.publishTaskProgressLocked(state.latest)
}

// IndexStats 供首次连接和断线恢复使用。即使 SSE 尚在节流窗口内，也读取扫描器最新状态。
func (l *Library) IndexStats() TaskProgress {
	l.taskMu.Lock()
	defer l.taskMu.Unlock()
	if state := l.taskProgress["index"]; state != nil {
		return indexProgress(state.latest)
	}
	return indexProgress(taskProgressRequest{})
}

func indexProgress(request taskProgressRequest) TaskProgress {
	// 扫描由 scanMu 串行执行。文件数来自扫描器，缩略图队列可能在扫描结束后继续工作。
	p := TaskProgress{Task: "index", ActiveResources: []TaskActiveResource{}}
	if request.phase != "" {
		p.Active = 1
		p.Phase, p.Processed, p.Total = request.phase, request.processed, request.total
	}
	return p
}

// publishTaskProgressLocked 在 taskMu 内取快照并发布，保证慢快照不会晚于新状态入总线。
func (l *Library) publishTaskProgressLocked(request taskProgressRequest) {
	if request.task == "index" {
		l.Bus.Publish(EventTaskProgress, indexProgress(request))
		return
	}
	thumb := l.ThumbnailStats()
	l.Bus.Publish(EventTaskProgress, TaskProgress{
		Task: request.task, Pending: thumb.Pending, Active: thumb.Active, ActiveResources: thumb.ActiveResources,
	})
}

func (l *Library) stopTaskProgress() {
	l.taskMu.Lock()
	defer l.taskMu.Unlock()
	l.taskStopped = true
	for _, state := range l.taskProgress {
		if state.timer != nil {
			state.timer.Stop()
		}
	}
	l.taskProgress = nil
}
