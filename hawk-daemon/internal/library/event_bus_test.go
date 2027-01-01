package library

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

func offerTestEvent(t *testing.T, b *EventBus, sub *subscriber, name string, payload any) bool {
	t.Helper()
	data, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.sequence++
	return b.offer(sub, Event{Sequence: b.sequence, Name: name, Data: data})
}

func drainTestSubscriber(t *testing.T, sub *subscriber) []Event {
	t.Helper()
	go sub.run()
	var events []Event
	for {
		select {
		case event, ok := <-sub.ch:
			if !ok {
				return events
			}
			events = append(events, event)
		case <-time.After(2 * time.Second):
			sub.stop()
			t.Fatal("订阅排空超时")
		}
	}
}

func TestEventSubscriberCoalescesStateWithoutReorderingControl(t *testing.T) {
	bus := newEventBus(8)
	sub := newSubscriber(8)
	offerTestEvent(t, bus, sub, EventLocksChanged, map[string]any{"folders": []string{"a"}})
	offerTestEvent(t, bus, sub, EventTaskProgress, TaskProgress{Task: "thumbnail", Processed: 1})
	offerTestEvent(t, bus, sub, EventTaskProgress, TaskProgress{Task: "index", Processed: 3})
	offerTestEvent(t, bus, sub, EventTaskProgress, TaskProgress{Task: "thumbnail", Processed: 2})
	offerTestEvent(t, bus, sub, EventItemUpdated, ItemDTO{ID: "item", Path: "old"})
	offerTestEvent(t, bus, sub, EventItemUpdated, ItemDTO{ID: "item", Path: "new"})

	if len(sub.queue) != 4 {
		t.Fatalf("合并后队列长度 = %d，期望 4", len(sub.queue))
	}
	if sub.queue[0].Name != EventLocksChanged || sub.queue[0].Sequence != 1 {
		t.Fatalf("控制事件位置被改变: %+v", sub.queue[0])
	}
	if sub.queue[1].Sequence != 2 || sub.queue[2].Sequence != 3 || sub.queue[3].Sequence != 5 {
		t.Fatalf("合并后的序列号顺序错误: %+v", sub.queue)
	}
	var progress TaskProgress
	if err := json.Unmarshal(sub.queue[1].Data, &progress); err != nil || progress.Processed != 2 {
		t.Fatalf("任务状态不是最新快照: %+v, %v", progress, err)
	}
	var dto ItemDTO
	if err := json.Unmarshal(sub.queue[3].Data, &dto); err != nil || dto.Path != "new" {
		t.Fatalf("素材状态不是最新快照: %+v, %v", dto, err)
	}
	if got := bus.coalesced.Load(); got != 2 {
		t.Fatalf("合并计数 = %d，期望 2", got)
	}
	if sub.closed {
		t.Fatal("纯状态合并不应触发断开")
	}
}

func TestEventSubscriberQueueFullPreservesControlsAndSignalsRecovery(t *testing.T) {
	bus := newEventBus(4)
	sub := newSubscriber(4)
	offerTestEvent(t, bus, sub, EventItemUpdated, ItemDTO{ID: "one"})
	offerTestEvent(t, bus, sub, EventLocksChanged, map[string]any{"folders": []string{"private"}})
	offerTestEvent(t, bus, sub, EventItemRemoved, map[string]string{"id": "two"})
	offerTestEvent(t, bus, sub, EventGlobalFilterChange, GlobalFilterSnapshot{})
	offerTestEvent(t, bus, sub, EventLanAccessChanged, map[string]bool{"changed": true})

	if len(sub.queue) != 4 || !sub.closed {
		t.Fatalf("满载恢复状态 len=%d closed=%v", len(sub.queue), sub.closed)
	}
	events := drainTestSubscriber(t, sub)
	if len(events) != 4 {
		t.Fatalf("排空事件数 = %d，期望 4", len(events))
	}
	wantNames := []string{EventLocksChanged, EventGlobalFilterChange, EventLanAccessChanged, EventStreamReset}
	for i, want := range wantNames {
		if events[i].Name != want {
			t.Fatalf("事件 %d = %s，期望 %s", i, events[i].Name, want)
		}
	}
	if events[0].Sequence != 2 || events[1].Sequence != 4 || events[2].Sequence != 5 || events[3].Sequence != 6 {
		t.Fatalf("恢复帧序列号错误: %+v", events)
	}
	if events[1].Sequence-events[0].Sequence <= 1 {
		t.Fatal("测试未产生被丢弃事件造成的序列号跳跃")
	}
	if events[len(events)-1].Name != EventStreamReset {
		t.Fatal("序列号跳跃后缺少显式恢复信号")
	}
	if got := bus.dropped.Load(); got != 2 {
		t.Fatalf("丢弃计数 = %d，期望 2", got)
	}
	if got := bus.recoveries.Load(); got != 1 {
		t.Fatalf("恢复计数 = %d，期望 1", got)
	}
}

func TestEventSubscriberControlOnlyQueueClosesAfterAcceptedEvents(t *testing.T) {
	bus := newEventBus(2)
	sub := newSubscriber(2)
	offerTestEvent(t, bus, sub, EventLocksChanged, map[string]any{"folders": []string{"a"}})
	offerTestEvent(t, bus, sub, EventLanAccessChanged, map[string]bool{"changed": true})
	if !sub.closed || len(sub.queue) != 2 {
		t.Fatalf("控制队列满后应排空关闭: %+v", sub.queue)
	}
	offerTestEvent(t, bus, sub, EventLocksChanged, map[string]any{"folders": []string{"later"}})
	if len(sub.queue) != 2 {
		t.Fatal("关闭后的订阅仍接受了控制事件")
	}
	events := drainTestSubscriber(t, sub)
	if len(events) != 2 || events[0].Name != EventLocksChanged || events[1].Name != EventLanAccessChanged {
		t.Fatalf("已接受控制事件未完整排空: %+v", events)
	}
	if bus.dropped.Load() != 0 || bus.recoveries.Load() != 0 || bus.lagged.Load() != 1 {
		t.Fatalf("控制边界指标错误: %+v", bus.Metrics())
	}
}

func TestEventSubscriberHighFrequencyEventsStayBounded(t *testing.T) {
	bus := newEventBus(8)
	sub := newSubscriber(8)
	for i := 0; i < 1000; i++ {
		offerTestEvent(t, bus, sub, EventTaskProgress, TaskProgress{Task: "index", Processed: i})
	}
	if len(sub.queue) != 1 || bus.coalesced.Load() != 999 {
		t.Fatalf("同键高频状态未合并: len=%d metrics=%+v", len(sub.queue), bus.Metrics())
	}
	for i := 0; i < 1000; i++ {
		offerTestEvent(t, bus, sub, EventItemUpdated, ItemDTO{ID: fmt.Sprintf("item-%d", i)})
		if len(sub.queue) > sub.capacity {
			t.Fatalf("第 %d 条事件后队列超过容量: %d", i, len(sub.queue))
		}
	}
	if len(sub.queue) != sub.capacity || !sub.closed || bus.dropped.Load() == 0 || bus.recoveries.Load() != 1 {
		t.Fatalf("高频异键事件未触发有界恢复: len=%d closed=%v metrics=%+v", len(sub.queue), sub.closed, bus.Metrics())
	}
}

func TestEventBusSlowClientReconnectContinuesSequence(t *testing.T) {
	bus := newEventBus(3)
	id, events := bus.Subscribe()
	for i := 0; i < 32 && bus.recoveries.Load() == 0; i++ {
		if i%3 == 1 {
			bus.Publish(EventLocksChanged, map[string]any{"folders": []string{fmt.Sprintf("p-%d", i)}})
		} else {
			bus.Publish(EventItemUpdated, ItemDTO{ID: fmt.Sprintf("item-%d", i)})
		}
	}
	if bus.recoveries.Load() != 1 {
		t.Fatalf("慢客户端未触发恢复: %+v", bus.Metrics())
	}
	bus.mu.Lock()
	sub := bus.subs[id]
	bus.mu.Unlock()
	sub.mu.Lock()
	depth := len(sub.queue)
	sub.mu.Unlock()
	if depth > sub.capacity {
		t.Fatalf("慢客户端队列超过容量: %d > %d", depth, sub.capacity)
	}

	var lastSequence uint64
	seenReset := false
	seenControl := false
	for {
		select {
		case event, ok := <-events:
			if !ok {
				if !seenReset || !seenControl {
					t.Fatalf("恢复前缺少控制或恢复事件 reset=%v control=%v", seenReset, seenControl)
				}
				bus.Unsubscribe(id)
				id, next := bus.Subscribe()
				bus.Publish(EventLocksChanged, map[string]any{"folders": []string{"after-reconnect"}})
				select {
				case event := <-next:
					if event.Sequence <= lastSequence {
						t.Fatalf("重连序列号回退: %d <= %d", event.Sequence, lastSequence)
					}
				case <-time.After(2 * time.Second):
					t.Fatal("重连后未收到事件")
				}
				bus.Unsubscribe(id)
				if bus.SubscriberCount() != 0 {
					t.Fatal("订阅注销后仍有残留")
				}
				return
			}
			if event.Sequence > lastSequence {
				lastSequence = event.Sequence
			}
			seenReset = seenReset || event.Name == EventStreamReset
			seenControl = seenControl || event.Name == EventLocksChanged
		case <-time.After(2 * time.Second):
			bus.Unsubscribe(id)
			t.Fatal("慢客户端恢复流未关闭")
		}
	}
}

func TestEventBusUnsubscribeStopsRecoveryDrain(t *testing.T) {
	bus := newEventBus(1)
	id, events := bus.Subscribe()
	bus.Publish(EventLocksChanged, map[string]any{"folders": []string{"private"}})
	bus.Unsubscribe(id)
	for {
		select {
		case _, ok := <-events:
			if !ok {
				return
			}
		case <-time.After(2 * time.Second):
			t.Fatal("取消慢客户端后发送 goroutine 未退出")
		}
	}
}

func TestEventCoalescingDoesNotCrossTransitions(t *testing.T) {
	for _, barrier := range []string{EventItemTrashed, EventItemRemoved, EventItemsUpdated, EventLocksChanged} {
		t.Run(barrier, func(t *testing.T) {
			bus, sub := newEventBus(8), newSubscriber(8)
			offerTestEvent(t, bus, sub, EventItemRestored, ItemDTO{ID: "x", Path: "first"})
			offerTestEvent(t, bus, sub, barrier, map[string]string{"id": "x"})
			offerTestEvent(t, bus, sub, EventItemRestored, ItemDTO{ID: "x", Path: "last"})
			if len(sub.queue) != 3 || sub.queue[1].Name != barrier || sub.queue[2].Sequence != 3 || sub.queue[2].Name != EventItemRestored {
				t.Fatalf("latest restore was reordered before %s: queued=%d", barrier, len(sub.queue))
			}
		})
	}
}
