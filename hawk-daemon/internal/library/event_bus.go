package library

import (
	"encoding/json"
	"slices"
	"sync"
	"sync/atomic"
)

const eventSubscriberCapacity = 256

// Event 是一条已序列化的 SSE 事件。Sequence 在进程内全局单调递增。
type Event struct {
	Sequence uint64
	Name     string
	Data     []byte
}

// EventBusMetrics 是 SSE 背压的进程级累计指标与当前队列快照。
type EventBusMetrics struct {
	Subscribers   int    `json:"subscribers"`
	QueueCapacity int    `json:"queue_capacity"`
	QueueDepth    int    `json:"queue_depth"`
	Coalesced     uint64 `json:"coalesced"`
	Dropped       uint64 `json:"dropped"`
	Recoveries    uint64 `json:"recoveries"`
	Lagged        uint64 `json:"lagged"`
}

// EventBus 是进程内 SSE 广播总线。每个订阅有独立有界队列和一条发送中的事件。
// 可重建事件可以合并或为恢复信号让位；控制事件只保留或随流断开后全量恢复。
type EventBus struct {
	mu       sync.Mutex
	nextID   uint64
	sequence uint64
	capacity int
	subs     map[uint64]*subscriber

	coalesced  atomic.Uint64
	dropped    atomic.Uint64
	recoveries atomic.Uint64
	lagged     atomic.Uint64
}

type subscriber struct {
	ch       chan Event
	ready    chan struct{}
	done     chan struct{}
	stopOnce sync.Once

	mu       sync.Mutex
	queue    []Event
	capacity int
	closed   bool
}

func NewEventBus() *EventBus { return newEventBus(eventSubscriberCapacity) }

func newEventBus(capacity int) *EventBus {
	if capacity < 1 {
		capacity = 1
	}
	return &EventBus{capacity: capacity, subs: map[uint64]*subscriber{}}
}

func newSubscriber(capacity int) *subscriber {
	return &subscriber{
		ch:       make(chan Event),
		ready:    make(chan struct{}, 1),
		done:     make(chan struct{}),
		queue:    make([]Event, 0, capacity),
		capacity: capacity,
	}
}

func (b *EventBus) Subscribe() (uint64, <-chan Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.nextID++
	id := b.nextID
	sub := newSubscriber(b.capacity)
	b.subs[id] = sub
	go sub.run()
	return id, sub.ch
}

func (b *EventBus) Unsubscribe(id uint64) {
	b.mu.Lock()
	sub, ok := b.subs[id]
	if ok {
		delete(b.subs, id)
	}
	b.mu.Unlock()
	if ok {
		sub.stop()
	}
}

func (s *subscriber) stop() { s.stopOnce.Do(func() { close(s.done) }) }

func (s *subscriber) notify() {
	select {
	case s.ready <- struct{}{}:
	default:
	}
}

// run 只有它会关闭 ch。关闭分两种：Unsubscribe 立即丢弃，背压则保留控制事件并排空。
func (s *subscriber) run() {
	defer close(s.ch)
	for {
		s.mu.Lock()
		if len(s.queue) > 0 {
			event := s.queue[0]
			copy(s.queue, s.queue[1:])
			s.queue[len(s.queue)-1] = Event{}
			s.queue = s.queue[:len(s.queue)-1]
			s.mu.Unlock()
			select {
			case s.ch <- event:
			case <-s.done:
				return
			}
			continue
		}
		closed := s.closed
		s.mu.Unlock()
		if closed {
			return
		}
		select {
		case <-s.ready:
		case <-s.done:
			return
		}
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
	b.mu.Lock()
	defer b.mu.Unlock()
	b.sequence++
	event := Event{Sequence: b.sequence, Name: name, Data: slices.Clone(data)}
	for _, sub := range b.subs {
		b.offer(sub, event)
	}
}

// offer 在 b.mu 内调用。返回 false 表示订阅在排空后关闭；订阅表保留到 Unsubscribe，
// 这样网络上下文取消仍能停止正在排空的 goroutine。
func (b *EventBus) offer(sub *subscriber, event Event) bool {
	sub.mu.Lock()
	defer sub.mu.Unlock()
	if sub.closed {
		return false
	}

	if key := eventMergeKey(event); key != "" {
		// 只在连续的同类状态帧内合并，不能把新状态移到删除、恢复或锁事件之前。
		for i := len(sub.queue) - 1; i >= 0 && sub.queue[i].Name == event.Name; i-- {
			if eventMergeKey(sub.queue[i]) != key {
				continue
			}
			// 保留原位置与序列号，控制事件的相对顺序不被状态刷新打乱。
			event.Sequence = sub.queue[i].Sequence
			sub.queue[i] = event
			b.coalesced.Add(1)
			return true
		}
	}
	if len(sub.queue) < sub.capacity {
		sub.queue = append(sub.queue, event)
		if len(sub.queue) == sub.capacity && oldestRebuildable(sub.queue) < 0 {
			// 没有可丢弃事件时立即停止接收后续事件，所有已接受的控制事件仍会排空。
			sub.closed = true
			b.lagged.Add(1)
		}
		sub.notify()
		return !sub.closed
	}

	// 队列已满。可重建的当前事件直接丢弃；控制事件先替换最旧的可重建事件。
	b.lagged.Add(1)
	if eventRebuildable(event.Name) {
		b.dropped.Add(1)
	} else {
		index := oldestRebuildable(sub.queue)
		if index < 0 {
			sub.closed = true
			sub.notify()
			return false
		}
		sub.removeAt(index)
		b.dropped.Add(1)
		sub.queue = append(sub.queue, event)
	}

	// 尽量显式发送恢复信号。若队列全为控制事件，仍通过关闭流触发同样的全量恢复。
	if len(sub.queue) >= sub.capacity {
		index := oldestRebuildable(sub.queue)
		if index < 0 {
			sub.closed = true
			sub.notify()
			return false
		}
		sub.removeAt(index)
		b.dropped.Add(1)
	}
	b.sequence++
	data, _ := json.Marshal(map[string]string{"reason": "queue_full"})
	sub.queue = append(sub.queue, Event{Sequence: b.sequence, Name: EventStreamReset, Data: data})
	sub.closed = true
	sub.notify()
	b.recoveries.Add(1)
	return false
}

func (s *subscriber) removeAt(index int) {
	copy(s.queue[index:], s.queue[index+1:])
	s.queue[len(s.queue)-1] = Event{}
	s.queue = s.queue[:len(s.queue)-1]
}

func oldestRebuildable(queue []Event) int {
	for i := range queue {
		if eventRebuildable(queue[i].Name) {
			return i
		}
	}
	return -1
}

// eventRebuildable 列出可通过 item/skeleton、folder/list 或状态快照重建的事件。
// 未登记的事件默认按控制事件保留，避免新增控制契约被旧队列策略静默丢弃。
func eventRebuildable(name string) bool {
	switch name {
	case EventItemAdded, EventItemsAdded, EventItemUpdated, EventItemInvalidated,
		EventItemsUpdated, EventItemTrashed, EventItemRestored, EventItemRemoved,
		EventFolderChanged, EventLibraryUpdated, EventGlobalFilterChange, EventTaskProgress:
		return true
	default:
		return false
	}
}

// eventMergeKey 只合并同键的最新完整状态。增量事件和控制事件不合并。
func eventMergeKey(event Event) string {
	switch event.Name {
	case EventTaskProgress:
		var payload struct {
			Task string `json:"task"`
		}
		if json.Unmarshal(event.Data, &payload) == nil && payload.Task != "" {
			return event.Name + "\x00" + payload.Task
		}
	case EventItemUpdated, EventItemRestored:
		var payload struct {
			ID string `json:"id"`
		}
		if json.Unmarshal(event.Data, &payload) == nil && payload.ID != "" {
			return event.Name + "\x00" + payload.ID
		}
	case EventFolderChanged, EventLibraryUpdated, EventGlobalFilterChange:
		return event.Name
	}
	return ""
}

func (b *EventBus) Metrics() EventBusMetrics {
	b.mu.Lock()
	metrics := EventBusMetrics{
		Subscribers:   len(b.subs),
		QueueCapacity: b.capacity,
		Coalesced:     b.coalesced.Load(),
		Dropped:       b.dropped.Load(),
		Recoveries:    b.recoveries.Load(),
		Lagged:        b.lagged.Load(),
	}
	for _, sub := range b.subs {
		sub.mu.Lock()
		metrics.QueueDepth += len(sub.queue)
		sub.mu.Unlock()
	}
	b.mu.Unlock()
	return metrics
}

func (b *EventBus) Lagged() uint64 { return b.lagged.Load() }

func (b *EventBus) SubscriberCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.subs)
}
