// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { clearUnlockTicket, configureApi, setUnlockTicket } from './client';
import { connectEvents, type EventHandlers } from './events';

class MockEventSource extends EventTarget {
  static instances: MockEventSource[] = [];
  readonly url: string;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    super();
    this.url = url;
    MockEventSource.instances.push(this);
  }

  emit(type: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }

  close() {
    this.closed = true;
  }
}

function handlers(): EventHandlers {
  return {
    onAdded: vi.fn(),
    onItemsAdded: vi.fn(),
    onUpdated: vi.fn(),
    onInvalidated: vi.fn(),
    onItemsUpdated: vi.fn(),
    onTrashed: vi.fn(),
    onRestored: vi.fn(),
    onRemoved: vi.fn(),
    onTaskProgress: vi.fn(),
    onFolderChanged: vi.fn(),
    onLibraryUpdated: vi.fn(),
    onGlobalFilterChanged: vi.fn(),
    onLocksChanged: vi.fn(),
    onLanAccessChanged: vi.fn(),
    onOpen: vi.fn(),
    onReconnect: vi.fn(),
  };
}

describe('connectEvents 解锁票据', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal('EventSource', MockEventSource);
    configureApi({ api: 'http://localhost', credential: '' });
  });

  afterEach(() => {
    vi.useRealTimers();
    clearUnlockTicket();
    vi.unstubAllGlobals();
  });

  it('连续的单条更新合并提交，进度帧不打断，位置失效前先处理旧更新', () => {
    vi.useFakeTimers();
    const callbacks = handlers();
    const disconnect = connectEvents(callbacks);
    const source = MockEventSource.instances[0];
    source.emit('item.updated', { id: 'a' });
    source.emit('task.progress', { task: 'thumbnail' });
    vi.advanceTimersByTime(10);
    source.emit('item.updated', { id: 'b' });
    expect(callbacks.onUpdated).not.toHaveBeenCalled();
    expect(callbacks.onTaskProgress).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(6);
    expect(callbacks.onItemsUpdated).toHaveBeenCalledExactlyOnceWith([{ id: 'a' }, { id: 'b' }]);
    source.emit('item.updated', { id: 'c' });
    source.emit('item.invalidated', { id: 'c' });
    expect(callbacks.onUpdated).toHaveBeenCalledBefore(vi.mocked(callbacks.onInvalidated));
    expect(callbacks.onInvalidated).toHaveBeenCalledWith(['c']);
    source.emit('items.updated', { items: [], invalidated_ids: ['x', 'y'] });
    expect(callbacks.onInvalidated).toHaveBeenLastCalledWith(['x', 'y']);
    expect(callbacks.onItemsUpdated).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(callbacks.onUpdated).toHaveBeenCalledExactlyOnceWith({ id: 'c' });
    disconnect();
  });

  it('切换解锁票据和离开当前库会丢弃旧连接的待处理更新', async () => {
    vi.useFakeTimers();
    const callbacks = handlers();
    const disconnect = connectEvents(callbacks);
    const old = MockEventSource.instances[0];
    old.emit('item.updated', { id: 'old' });
    setUnlockTicket('new');
    await nextTick();
    old.emit('item.updated', { id: 'stale' });
    vi.advanceTimersByTime(16);
    MockEventSource.instances[1].emit('item.updated', { id: 'current' });
    disconnect();
    MockEventSource.instances[1].emit('item.updated', { id: 'late' });
    vi.runAllTimers();
    expect(callbacks.onUpdated).not.toHaveBeenCalled();
    expect(callbacks.onItemsUpdated).not.toHaveBeenCalled();
  });

  it('票据变化时重连并更新 unlock 查询参数', async () => {
    const callbacks = handlers();
    const disconnect = connectEvents(callbacks);
    expect(MockEventSource.instances[0].url).toBe('http://localhost/api/v1/events');
    MockEventSource.instances[0].onopen?.();
    expect(callbacks.onOpen).toHaveBeenCalledTimes(1);

    setUnlockTicket('ticket / secret');
    await nextTick();
    expect(MockEventSource.instances).toHaveLength(2);
    expect(MockEventSource.instances[0].closed).toBe(true);
    expect(MockEventSource.instances[1].url).toBe('http://localhost/api/v1/events?unlock=ticket%20%2F%20secret');

    clearUnlockTicket();
    await nextTick();
    expect(MockEventSource.instances).toHaveLength(3);
    expect(MockEventSource.instances[1].closed).toBe(true);
    expect(MockEventSource.instances[2].url).toBe('http://localhost/api/v1/events');

    disconnect();
    expect(MockEventSource.instances[2].closed).toBe(true);
  });
});
