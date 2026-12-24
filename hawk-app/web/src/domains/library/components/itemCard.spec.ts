// @vitest-environment jsdom
// ItemCard 长按检测（移动端条目菜单入口）：触屏按住 500ms 触发 menu、移动/抬手/鼠标不触发、
// 长按后松手的首个 click 被吞（防触屏单击语义在菜单背后再触发）。
// jsdom 无 PointerEvent：用 MouseEvent 补 pointerType 属性构造。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';

// api 层整体 mock（组件测试只关心交互分支）
vi.mock('@/shared/api/endpoints', () => ({ api: { thumbnailUrl: vi.fn(() => 'thumb'), fileUrl: vi.fn(() => 'file') } }));

import ItemCard from './ItemCard.vue';
import { api } from '@/shared/api/endpoints';
import type { Item } from '@/shared/types';

// 图片加载走 fetch + AbortController；组件用例只关心选档参数，图片请求保持挂起，卸载时确定取消。
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    ),
  );
});
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) {
    wrapper.unmount();
  }
  vi.unstubAllGlobals();
});

const item = {
  id: 'a1',
  path: 'a1',
  name: 'img',
  ext: 'jpg',
  star: 0,
  width: 100,
  height: 100,
  resource_kind: 'image',
} as unknown as Item;

/** jsdom 无 PointerEvent：MouseEvent 补 pointerType */
function pointer(type: string, pointerType: string, x = 0, y = 0): PointerEvent {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  return e as unknown as PointerEvent;
}

const wrappers: VueWrapper[] = [];

function mountCard(value = item, props: { width?: number; height?: number; viewportRoot?: HTMLElement | null } = {}) {
  const wrapper = mount(ItemCard, { props: { item: value, selected: false, ...props } });
  wrappers.push(wrapper);
  return wrapper;
}

function unmountCard(wrapper: VueWrapper) {
  const index = wrappers.indexOf(wrapper);
  if (index >= 0) wrappers.splice(index, 1);
  wrapper.unmount();
}

async function drainMicrotasks() {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
  }
}

async function pressAndHold(wrapper: ReturnType<typeof mountCard>, pointerType = 'touch') {
  const card = wrapper.find('.card');
  card.element.dispatchEvent(pointer('pointerdown', pointerType, 10, 10));
  await wrapper.vm.$nextTick();
  vi.advanceTimersByTime(500);
  await wrapper.vm.$nextTick();
}

describe('ItemCard 缩略图', () => {
  it('网格按最长边实际显示像素与 DPR 选择 512/1024 档', () => {
    setActivePinia(createPinia());
    const originalDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
    mountCard();
    expect(api.thumbnailUrl).toHaveBeenLastCalledWith(item.id, 512);

    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
    mountCard(item, { width: 300, height: 160 });
    // 300 CSS px × 2 DPR = 600 设备像素 > 512，改用 1024 档。
    expect(api.thumbnailUrl).toHaveBeenLastCalledWith(item.id, 1024);
    if (originalDpr) Object.defineProperty(window, 'devicePixelRatio', originalDpr);
  });

  it('非图片/视频不请求缩略图，直接显示扩展名占位', () => {
    setActivePinia(createPinia());
    vi.mocked(api.thumbnailUrl).mockClear();
    const wrapper = mountCard({ ...item, ext: 'pdf', resource_kind: 'document' });
    expect(api.thumbnailUrl).not.toHaveBeenCalled();
    expect(wrapper.find('.placeholder').text()).toBe('pdf');
  });

  it('卡片卸载（滚出虚拟窗口）时取消在途缩略图请求，不留下重试', () => {
    setActivePinia(createPinia());
    const wrapper = mountCard();
    const fetchMock = vi.mocked(fetch);
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    unmountCard(wrapper);
    expect(signal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('以滚动容器为 IntersectionObserver root 预热：接近视口才加载，离屏后取消在途请求', async () => {
    setActivePinia(createPinia());
    const observer = {
      notify: undefined as undefined | ((entries: IntersectionObserverEntry[]) => void),
      options: undefined as IntersectionObserverInit | undefined,
    };
    const observe = vi.fn();
    const disconnect = vi.fn();
    const root = document.createElement('div');
    class FakeIntersectionObserver {
      root = null;
      rootMargin = '';
      thresholds: number[] = [];
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observer.notify = (entries) => callback(entries, {} as IntersectionObserver);
        observer.options = options;
      }
      observe = observe;
      unobserve() {}
      disconnect = disconnect;
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);

    const wrapper = mountCard(item, { viewportRoot: root });
    await nextTick();
    expect(observer.options?.root).toBe(root);
    expect(observer.options?.rootMargin).toBe('200px 0px');
    const fetchMock = vi.mocked(fetch);
    expect(fetchMock).not.toHaveBeenCalled();
    observer.notify!([{ isIntersecting: true } as IntersectionObserverEntry]);
    await nextTick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);

    observer.notify!([{ isIntersecting: false } as IntersectionObserverEntry]);
    await nextTick();
    expect(signal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unmountCard(wrapper);
    expect(disconnect).toHaveBeenCalled();
  });

  it('缩略图重试耗尽后显示占位，item.updated 到达时立即重新加载', async () => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 404, blob: async () => new Blob() }) as Response),
    );
    const wrapper = mountCard();
    await drainMicrotasks();
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    await drainMicrotasks();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(4);
    expect(wrapper.find('.placeholder').exists()).toBe(true);

    await wrapper.setProps({ item: { ...item } });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(5);
    expect(wrapper.find('.placeholder').exists()).toBe(false);
    unmountCard(wrapper);
  });

  it('缩略图加载中普通 item.updated 不取消或重启在途下载', async () => {
    setActivePinia(createPinia());
    const wrapper = mountCard();
    const fetchMock = vi.mocked(fetch);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);

    await wrapper.setProps({ item: { ...item } });
    await nextTick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(false);
    unmountCard(wrapper);
  });

  it('缩略图加载成功后 item.updated 不重新请求，已显示图片保持既有行为不变', async () => {
    setActivePinia(createPinia());
    const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: vi.fn(() => 'blob:thumb-ok') });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob(['img']) }) as Response),
    );
    try {
      const wrapper = mountCard();
      await drainMicrotasks();
      await nextTick();
      const img = wrapper.find('.thumb img');
      expect(img.exists()).toBe(true);
      expect(img.attributes('src')).toBe('blob:thumb-ok');
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);

      await wrapper.setProps({ item: { ...item } });
      await nextTick();
      await drainMicrotasks();
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
      expect(wrapper.find('.thumb img').element).toBe(img.element);
      unmountCard(wrapper);
    } finally {
      if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
      else delete (URL as unknown as Record<string, unknown>).createObjectURL;
    }
  });

  it('缩略图解码失败后 item.updated 触发重新加载', async () => {
    setActivePinia(createPinia());
    const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    let fetchCount = 0;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => `blob:thumb-${fetchCount}`),
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetchCount++;
        return { ok: true, status: 200, blob: async () => new Blob(['img']) } as Response;
      }),
    );
    try {
      const wrapper = mountCard();
      await drainMicrotasks();
      await nextTick();
      expect(wrapper.find('.thumb img').attributes('src')).toBe('blob:thumb-1');
      await wrapper.find('.thumb img').trigger('error');
      await nextTick();
      expect(wrapper.find('.placeholder').exists()).toBe(true);
      expect(wrapper.find('.thumb img').exists()).toBe(false);

      await wrapper.setProps({ item: { ...item } });
      await drainMicrotasks();
      await nextTick();
      expect(fetchCount).toBe(2);
      expect(wrapper.find('.thumb img').attributes('src')).toBe('blob:thumb-2');
      expect(wrapper.find('.placeholder').exists()).toBe(false);
      unmountCard(wrapper);
    } finally {
      if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
      else delete (URL as unknown as Record<string, unknown>).createObjectURL;
      if (originalRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
      else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
    }
  });

  it('视频显示播放与时长角标，图片不显示', () => {
    setActivePinia(createPinia());
    const wrapper = mountCard({
      ...item,
      resource_kind: 'video',
      media: { status: 'ready', duration_ms: 65_000, mime_type: 'video/mp4', video_codec: 'h264', audio_codec: 'aac', has_audio: true },
    });
    expect(wrapper.find('.play-badge').exists()).toBe(true);
    expect(wrapper.find('.duration-badge').text()).toBe('1:05');
    wrapper.unmount();
    const image = mountCard();
    expect(image.find('.play-badge').exists()).toBe(false);
    expect(image.find('.duration-badge').exists()).toBe(false);
  });
});

describe('ItemCard 长按', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('触屏按住 500ms 触发 menu（携带 item 与事件）', async () => {
    const wrapper = mountCard();
    await pressAndHold(wrapper);
    const events = wrapper.emitted('menu') as unknown as Array<[Item, PointerEvent]> | undefined;
    expect(events).toHaveLength(1);
    expect(events![0][0]).toStrictEqual(item);
    expect(events![0][1].clientX).toBe(10);
  });

  it('移动超阈值取消（滚动/滑动意图优先）', async () => {
    const wrapper = mountCard();
    const card = wrapper.find('.card');
    card.element.dispatchEvent(pointer('pointerdown', 'touch', 10, 10));
    await wrapper.vm.$nextTick();
    card.element.dispatchEvent(pointer('pointermove', 'touch', 40, 10));
    vi.advanceTimersByTime(500);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted('menu')).toBeUndefined();
  });

  it('500ms 内抬手不触发', async () => {
    const wrapper = mountCard();
    const card = wrapper.find('.card');
    card.element.dispatchEvent(pointer('pointerdown', 'touch', 10, 10));
    vi.advanceTimersByTime(100);
    card.element.dispatchEvent(pointer('pointerup', 'touch', 10, 10));
    vi.advanceTimersByTime(500);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted('menu')).toBeUndefined();
  });

  it('鼠标不参与长按（右键走 contextmenu）', async () => {
    const wrapper = mountCard();
    await pressAndHold(wrapper, 'mouse');
    expect(wrapper.emitted('menu')).toBeUndefined();
  });

  it('长按触发后松手的首个 click 被吞，后续 click 正常', async () => {
    const wrapper = mountCard();
    await pressAndHold(wrapper);
    const card = wrapper.find('.card');
    card.element.dispatchEvent(pointer('pointerup', 'touch', 10, 10));
    card.element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted('select')).toBeUndefined();
    card.element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted('select')).toHaveLength(1);
  });
});
