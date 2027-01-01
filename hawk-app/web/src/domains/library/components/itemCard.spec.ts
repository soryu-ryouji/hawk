// @vitest-environment jsdom
// ItemCard 长按检测（移动端条目菜单入口）：触屏按住 500ms 触发 menu、移动/抬手/鼠标不触发、
// 长按后松手的首个 click 被吞（防触屏单击语义在菜单背后再触发）。
// jsdom 无 PointerEvent：用 MouseEvent 补 pointerType 属性构造。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';

// api 层整体 mock（组件测试只关心交互分支）
vi.mock('@/shared/api/endpoints', () => ({ api: { thumbnailUrl: vi.fn((id: string, size: number) => `thumb-${id}-${size}`), fileUrl: vi.fn(() => 'file') } }));

import ItemCard from './ItemCard.vue';
import { useLibraryStore } from '../store';
import { itemKey } from '../logic/viewLogic';
import * as platform from '@/shared/lib/platform';
import * as drag from '@/shared/lib/dnd';
import { useConnectionLabel } from '@/shared/connection';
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

function mountCard(value = item, props: { width?: number; height?: number; pixelRatio?: number; priority?: 'normal' | 'low' | null } = {}) {
  const wrapper = mount(ItemCard, { props: { item: value, selected: false, priority: 'normal', pixelRatio: 1, ...props } });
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

async function mountWithThumbnail() {
  setActivePinia(createPinia());
  let serial = 0;
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => `blob:thumb-${++serial}`;
      static revokeObjectURL = vi.fn();
    },
  );
  vi.mocked(fetch).mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['img']) } as Response);
  const wrapper = mountCard();
  await drainMicrotasks();
  return wrapper;
}

async function pressAndHold(wrapper: ReturnType<typeof mountCard>, pointerType = 'touch') {
  const card = wrapper.find('.card');
  card.element.dispatchEvent(pointer('pointerdown', pointerType, 10, 10));
  await wrapper.vm.$nextTick();
  vi.advanceTimersByTime(500);
  await wrapper.vm.$nextTick();
}

it('远程拖出按选中位置读取骨架大小，不需要等待详情', async () => {
  setActivePinia(createPinia());
  const store = useLibraryStore();
  const first = { ...item, path: '目录/照片.png', size: 4 };
  const second = { ...item, id: 'b2', path: '另一个/照片.png', size: 2 ** 32 + 3 };
  store.skeleton = [first, second];
  const keys = [first, second].map(({ id, path }) => itemKey(id, path));
  store.selection = keys;
  const connection = useConnectionLabel();
  const previous = connection.kind.value;
  connection.kind.value = 'lan';
  try {
    vi.spyOn(platform, 'hasShell', 'get').mockReturnValue(true);
    const prepare = vi.spyOn(platform.shell, 'prepareDrag').mockResolvedValue('token');
    const start = vi.spyOn(drag, 'startNativeItemsDrag').mockImplementation(() => {});
    const canvas = document.createElement('canvas');
    canvas.toDataURL = () => 'icon';
    vi.spyOn(drag, 'dragPreview').mockReturnValue(canvas);
    const wrapper = mountCard(first);
    await wrapper.setProps({ selected: true });
    await wrapper.trigger('dragstart');
    await drainMicrotasks();
    expect(prepare).toHaveBeenCalledExactlyOnceWith(
      [first, second].map(({ id, path, size }) => ({ id, path, size })),
      undefined,
    );
    expect(start).toHaveBeenCalledWith(keys, [first.path, second.path], 'token', 'icon');
    expect(document.body.contains(canvas)).toBe(false);
  } finally {
    connection.kind.value = previous;
    vi.restoreAllMocks();
  }
});

describe('ItemCard 缩略图', () => {
  it('网格按最长边实际显示像素与 DPR 选择 512/1024 档', () => {
    setActivePinia(createPinia());
    mountCard();
    expect(api.thumbnailUrl).toHaveBeenLastCalledWith(item.id, 512);

    mountCard(item, { width: 300, height: 160, pixelRatio: 2 });
    // 300 CSS px × 2 DPR = 600 设备像素 > 512，改用 1024 档。
    expect(api.thumbnailUrl).toHaveBeenLastCalledWith(item.id, 1024);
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

  it('从预热进入可见区复用在途请求，滚出预热区立刻取消', async () => {
    setActivePinia(createPinia());
    const wrapper = mountCard(item, { priority: null });
    const fetchMock = vi.mocked(fetch);
    expect(fetchMock).not.toHaveBeenCalled();
    await wrapper.setProps({ priority: 'low' });
    await drainMicrotasks();
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await wrapper.setProps({ priority: 'normal' });
    expect(signal?.aborted).toBe(false);
    await wrapper.setProps({ priority: null });
    expect(signal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('短距离回滚复用已显示的图片，虚拟行卸载时才释放', async () => {
    const wrapper = await mountWithThumbnail();
    const img = wrapper.get('.thumb img');
    await img.trigger('load');
    await wrapper.setProps({ priority: null });
    expect(wrapper.get('.thumb img').element).toBe(img.element);
    await wrapper.setProps({ priority: 'normal' });
    expect(wrapper.get('.thumb img').element).toBe(img.element);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await wrapper.setProps({ priority: null });
    unmountCard(wrapper);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:thumb-1');
  });

  it('离屏切换缩略图尺寸时释放旧图，恢复原尺寸也不在预热区外加载', async () => {
    const wrapper = await mountWithThumbnail();
    await wrapper.get('.thumb img').trigger('load');
    await wrapper.setProps({ priority: null });
    await wrapper.setProps({ width: 600 });
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:thumb-1');
    expect(wrapper.find('.thumb img').exists()).toBe(false);
    await wrapper.setProps({ width: 100 });
    expect(fetch).toHaveBeenCalledTimes(1);
    await wrapper.setProps({ priority: 'normal' });
    await drainMicrotasks();
    expect(wrapper.get('.thumb img').attributes('src')).toBe('blob:thumb-2');
  });

  it('离开预热区时不保留尚未解码或解码失败的缩略图', async () => {
    const wrapper = await mountWithThumbnail();
    await wrapper.setProps({ priority: null });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:thumb-1');
    await wrapper.setProps({ priority: 'normal' });
    await drainMicrotasks();
    await wrapper.get('.thumb img').trigger('error');
    await wrapper.setProps({ priority: null });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:thumb-2');
  });

  it('404 退避期间收到生成完成通知会立即取图，保留原有重试上限', async () => {
    vi.useFakeTimers();
    try {
      setActivePinia(createPinia());
      vi.mocked(fetch).mockResolvedValue({ ok: false, status: 404 } as Response);
      const wrapper = mountCard();
      await drainMicrotasks();
      expect(fetch).toHaveBeenCalledTimes(1);
      await wrapper.setProps({ item: { ...item } });
      await drainMicrotasks();
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(fetch).toHaveBeenCalledTimes(2);
      unmountCard(wrapper);
    } finally {
      vi.useRealTimers();
    }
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

  it('缩略图加载成功后 item.updated 不重新请求或替换图片', async () => {
    const wrapper = await mountWithThumbnail();
    const img = wrapper.get('.thumb img');
    expect(img.attributes('src')).toBe('blob:thumb-1');
    await img.trigger('load');
    await wrapper.setProps({ item: { ...item } });
    await drainMicrotasks();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(wrapper.get('.thumb img').element).toBe(img.element);
  });

  it('缩略图解码失败后 item.updated 触发重新加载', async () => {
    const wrapper = await mountWithThumbnail();
    await wrapper.get('.thumb img').trigger('error');
    expect(wrapper.find('.placeholder').exists()).toBe(true);
    expect(wrapper.find('.thumb img').exists()).toBe(false);
    await wrapper.setProps({ item: { ...item } });
    await drainMicrotasks();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(wrapper.get('.thumb img').attributes('src')).toBe('blob:thumb-2');
    expect(wrapper.find('.placeholder').exists()).toBe(false);
  });

  it('视频分析失败时保留播放入口，不反复请求封面或显示零时长', async () => {
    setActivePinia(createPinia());
    const video: Item = {
      ...item,
      resource_kind: 'video',
      ext: 'mp4',
      media: { status: 'failed', duration_ms: 0, mime_type: 'video/mp4', video_codec: '', audio_codec: '', has_audio: false },
    };
    const wrapper = mountCard(video);
    await drainMicrotasks();
    expect(wrapper.find('.play-badge').exists()).toBe(true);
    expect(wrapper.find('.duration-badge').exists()).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    await wrapper.setProps({ item: { ...video, media: { ...video.media!, status: 'ready', duration_ms: 3000 } } });
    await drainMicrotasks();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(wrapper.get('.duration-badge').text()).toBe('0:03');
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
