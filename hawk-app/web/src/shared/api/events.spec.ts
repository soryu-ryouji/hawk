// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { clearUnlockTicket, configureApi, setUnlockTicket } from './client';
import { connectEvents, type EventHandlers } from './events';

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener = vi.fn();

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
    clearUnlockTicket();
    vi.unstubAllGlobals();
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
