// @vitest-environment jsdom
// 预览调度：当前页才请求原图，相邻页只用 1024 缩略图；切页/关闭确定取消在途请求。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';

const apiMocks = vi.hoisted(() => ({
  fileUrl: vi.fn((id: string, path: string) => `original-${id}-${path}`),
  thumbnailUrl: vi.fn((id: string, size: number) => `thumb-${id}-${size}`),
  itemDelete: vi.fn(),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: apiMocks }));
vi.mock('@/shared/composables/useLayout', async () => {
  const { ref } = await import('vue');
  return { useLayout: () => ({ narrow: ref(false), touch: ref(false) }) };
});
vi.mock('@/shared/lib/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/lib/platform')>();
  return { ...actual, hasShell: true };
});

import PreviewOverlay from './PreviewOverlay.vue';
import { clearUnlockTicket } from '@/shared/api/client';
import { imageLoader } from '@/shared/lib/imageLoader';
import { useLibraryStore } from '@/domains/library';
import { usePreviewStore } from '@/domains/preview';
import { itemKey } from '@/domains/library';
import type { Item, SkeletonItem } from '@/shared/types';

interface PendingImageRequest {
  url: string;
  signal?: AbortSignal;
  settled: boolean;
  resolve(status?: number): void;
}

const blobUrls = new WeakMap<Blob, string>();
const createObjectURL = vi.fn((blob: Blob) => blobUrls.get(blob) ?? 'blob:unknown');
const revokeObjectURL = vi.fn();
const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
let requests: PendingImageRequest[] = [];

function imageResponse(url: string, status: number): Response {
  const blob = new Blob(['image'], { type: 'image/webp' });
  blobUrls.set(blob, `blob:${url}`);
  return { ok: status >= 200 && status < 300, status, blob: async () => blob } as Response;
}

function installFetch() {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      return new Promise<Response>((resolve, reject) => {
        const request: PendingImageRequest = {
          url,
          signal: init?.signal ?? undefined,
          settled: false,
          resolve: (status = 200) => {
            if (request.settled) return;
            request.settled = true;
            resolve(imageResponse(url, status));
          },
        };
        init?.signal?.addEventListener('abort', () => {
          request.settled = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
        requests.push(request);
      });
    }),
  );
}

function requestsFor(url: string) {
  return requests.filter((request) => request.url === url);
}

async function resolvePendingImages(status = 200) {
  for (const request of [...requests]) {
    if (!request.settled) request.resolve(status);
  }
  await flushPromises();
  await nextTick();
}

async function drainMicrotasks() {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
  }
}

function fixture(id: string): Item {
  return {
    annotation: null,
    categories: [],
    ext: 'jpg',
    folders: [],
    height: 800,
    id,
    modification_time: 1,
    name: id,
    palette: [],
    path: `${id}.jpg`,
    paths: [`${id}.jpg`],
    size: 100,
    star: 0,
    tags: [],
    url: null,
    width: 1200,
    resource_kind: 'image',
  };
}

function videoFixture(id: string): Item {
  return {
    ...fixture(id),
    ext: 'mp4',
    path: `${id}.mp4`,
    paths: [`${id}.mp4`],
    resource_kind: 'video',
    media: { status: 'ready', duration_ms: 65_000, mime_type: 'video/mp4', video_codec: 'h264', audio_codec: 'aac', has_audio: true },
  };
}

function skeleton(item: Item): SkeletonItem {
  return {
    id: item.id,
    path: item.path,
    size: item.size,
    star: item.star,
    width: item.width,
    height: item.height,
    resource_kind: item.resource_kind,
    media: item.media,
  };
}

function mountPreview(items = [fixture('a'), fixture('b'), fixture('c')]) {
  const store = useLibraryStore();
  const preview = usePreviewStore();
  store.skeleton = items.map(skeleton);
  store.details = new Map(items.map((item) => [itemKey(item.id, item.path), item]));
  preview.openPreview(itemKey(items[1].id, items[1].path));
  const wrapper = mount(PreviewOverlay, {
    props: { item: items[1] },
    attachTo: document.body,
  });
  return { wrapper, current: items[1] };
}

beforeEach(() => {
  setActivePinia(createPinia());
  apiMocks.fileUrl.mockClear();
  apiMocks.thumbnailUrl.mockClear();
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL });
  installFetch();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  else delete (URL as unknown as Record<string, unknown>).createObjectURL;
  if (originalRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
});

describe('局域网预览', () => {
  it('删除完成前重新锁定，旧请求不会重新打开下一张', async () => {
    const { wrapper } = mountPreview();
    const preview = usePreviewStore();
    vi.spyOn(useLibraryStore(), 'requestSkeletonReload').mockImplementation(() => {});
    const removing = preview.removePreview();
    expect(apiMocks.itemDelete).toHaveBeenCalledWith('b', 'b.jpg');
    clearUnlockTicket();
    preview.closePreview();
    wrapper.unmount();
    await removing;
    expect(preview.previewId).toBeNull();
  });

  it('删除完成前主动翻页，保留用户已切换到的预览', async () => {
    const { wrapper } = mountPreview();
    const preview = usePreviewStore();
    vi.spyOn(useLibraryStore(), 'requestSkeletonReload').mockImplementation(() => {});
    const removing = preview.removePreview();
    preview.navigatePreview(-1);
    await removing;
    expect(preview.previewId).toBe(itemKey('a', 'a.jpg'));
    wrapper.unmount();
  });

  it.each(['thumb-b-1024', 'original-b-b.jpg'])('打开时复用网格小图，%s 解码后立即撤下，透明区域不透底', async (url) => {
    const card = imageLoader.acquire('thumb-b-512');
    await resolvePendingImages();
    const { wrapper } = mountPreview();
    card.release();
    const base = () => document.body.querySelector<HTMLElement>('.track-img:nth-child(2)')!;
    expect(document.body.querySelector('.overlay img:not([src])')).toBeNull();
    expect(base().style.backgroundImage).toContain('blob:thumb-b-512');
    expect(requests.filter((r) => r.url.endsWith('-512'))).toHaveLength(1);
    requestsFor(url)[0].resolve();
    await flushPromises();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    const decoded = url.startsWith('thumb') ? base() : document.body.querySelector('img.track-original')!;
    decoded.dispatchEvent(new Event('load'));
    await nextTick();
    expect(base().style.backgroundImage).toBe('');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:thumb-b-512');
    wrapper.unmount();
  });

  it('快速切页后释放旧小图，上一页延迟到达的底图不会清除当前小图', async () => {
    const cards = ['b', 'c'].map((id) => imageLoader.acquire(`thumb-${id}-512`));
    await resolvePendingImages();
    const { wrapper } = mountPreview();
    cards[0].release();
    usePreviewStore().openPreview(itemKey('c', 'c.jpg'));
    await wrapper.setProps({ item: fixture('c') });
    cards[1].release();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:thumb-b-512');
    requestsFor('thumb-b-1024')[0].resolve();
    await flushPromises();
    document.body.querySelector('.track-img')!.dispatchEvent(new Event('load'));
    await nextTick();
    expect(document.body.querySelector<HTMLElement>('.track-img:nth-child(2)')!.style.backgroundImage).toContain('blob:thumb-c-512');
    wrapper.unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:thumb-c-512');
  });

  it('翻页和关闭按钮独立于媒体轨道，排在 Electron 拖动区之后', async () => {
    const { wrapper } = mountPreview();
    const overlay = new DOMWrapper(document.body).get('.overlay');
    const dragRegion = overlay.get('.preview-drag-region');
    expect(dragRegion.attributes('aria-hidden')).toBe('true');
    expect(overlay.find('.swipe-track .pager').exists()).toBe(false);
    expect(dragRegion.element.nextElementSibling).toBe(overlay.get('.pager').element);
    expect(overlay.element.lastElementChild).toBe(overlay.get('.close').element);
    await overlay.get('[title="上一项"]').trigger('click');
    await overlay.get('[title="下一项"]').trigger('click');
    expect(wrapper.emitted('navigate')).toEqual([[-1], [1]]);
    wrapper.unmount();
  });

  it('只有一个素材时不显示冗余的序号与翻页按钮', async () => {
    const { wrapper } = mountPreview();
    useLibraryStore().skeleton = [skeleton(fixture('b'))];
    await nextTick();
    expect(document.querySelector('.pager')).toBeNull();
    const overlay = new DOMWrapper(document.body).get('.overlay');
    await overlay.trigger('wheel', { deltaY: -100 });
    expect(overlay.find('.reset').exists()).toBe(true);
    expect(overlay.find('.page-btn').exists()).toBe(false);
    wrapper.unmount();
  });

  it('当前页铺 1024 缩略图底图，原图就绪后覆盖；底图加载不把原图状态误标就绪', async () => {
    const { wrapper, current } = mountPreview();

    // 当前页也加载 1024 底图；原图只给当前页；相邻页原图不请求。
    expect(apiMocks.fileUrl).toHaveBeenCalledTimes(1);
    expect(apiMocks.fileUrl).toHaveBeenCalledWith(current.id, current.path);
    expect(apiMocks.thumbnailUrl).toHaveBeenCalledWith('a', 1024);
    expect(apiMocks.thumbnailUrl).toHaveBeenCalledWith('b', 1024);
    expect(apiMocks.thumbnailUrl).toHaveBeenCalledWith('c', 1024);
    expect(requestsFor('original-a-a.jpg')).toHaveLength(0);
    expect(requestsFor('original-c-c.jpg')).toHaveLength(0);
    expect(document.body.querySelector('.load-status')?.textContent).toContain('正在加载原图');
    expect(document.body.querySelector('.track-original')).not.toBeNull();
    expect(document.body.querySelector('.track-img.covered')).toBeNull();

    // 只完成 1024 底图、原图仍在途：底图可见，底图的 load 不得清掉“正在加载原图”。
    for (const request of requests.filter((entry) => entry.url.startsWith('thumb-'))) request.resolve();
    await flushPromises();
    await nextTick();
    const layerImgs = [...document.body.querySelectorAll<HTMLImageElement>('.track-img')];
    expect(layerImgs).toHaveLength(3);
    expect(layerImgs.map((img) => img.getAttribute('src'))).toEqual(['blob:thumb-a-1024', 'blob:thumb-b-1024', 'blob:thumb-c-1024']);
    expect(document.body.querySelector('.track-original')?.getAttribute('src')).toBeNull();
    layerImgs[1].dispatchEvent(new Event('load'));
    await nextTick();
    expect(document.body.querySelector('.load-status')?.textContent).toContain('正在加载原图');
    expect(document.body.querySelector('.track-img.covered')).toBeNull();

    // 原图就绪并解码后覆盖底图：底图标记 covered，状态提示撤去。
    requestsFor('original-b-b.jpg')[0].resolve();
    await flushPromises();
    await nextTick();
    const originalImg = document.body.querySelector<HTMLImageElement>('.track-original');
    expect(originalImg?.getAttribute('src')).toBe('blob:original-b-b.jpg');
    originalImg!.dispatchEvent(new Event('load'));
    await nextTick();
    expect(document.body.querySelector('.load-status')).toBeNull();
    expect(layerImgs[1].classList.contains('covered')).toBe(true);
    expect(originalImg!.classList.contains('image')).toBe(false);

    // 缩放复用同一原图元素；transform 同时落在当前原图与当前底图（视觉一致），邻页不参与。
    const overlay = new DOMWrapper(document.body);
    await overlay.get('.overlay').trigger('wheel', { deltaY: 150 });
    await overlay.get('.overlay').trigger('wheel', { deltaY: -100 });
    const zoomed = document.body.querySelector<HTMLImageElement>('.track-original')!;
    expect(zoomed).toBe(originalImg);
    const scale = Number(zoomed.style.transform.match(/scale\(([\d.]+)\)/)?.[1]);
    expect(scale).toBeGreaterThan(1);
    expect(zoomed.classList.contains('image')).toBe(true);
    expect(layerImgs[1].style.transform).toBe(zoomed.style.transform);
    expect(layerImgs[0].style.transform).toBe('');
    expect(layerImgs[2].style.transform).toBe('');

    await overlay.get('.gesture').trigger('dblclick');
    expect(document.body.querySelector('.track-original.image')).toBeNull();
    expect(Number(zoomed.style.transform.match(/scale\(([\d.]+)\)/)?.[1])).toBe(1);
    wrapper.unmount();
  });

  it('原图加载失败时保留 1024 底图并显示失败提示，底图事件不覆盖失败态', async () => {
    const { wrapper } = mountPreview();
    for (const request of requests.filter((entry) => entry.url.startsWith('thumb-'))) request.resolve();
    await flushPromises();
    await nextTick();
    const base = document.body.querySelector<HTMLImageElement>('.track-img:nth-child(2)')!;
    expect(base.getAttribute('src')).toBe('blob:thumb-b-1024');
    base.dispatchEvent(new Event('load'));
    await nextTick();

    requestsFor('original-b-b.jpg')[0].resolve(404);
    await flushPromises();
    await nextTick();
    expect(document.body.querySelector('.load-status')?.textContent).toContain('原图加载失败');
    expect(document.body.querySelector('.track-original')?.getAttribute('src')).toBeNull();
    expect(base.classList.contains('covered')).toBe(false);
    expect(requestsFor('original-b-b.jpg')).toHaveLength(1);

    // 原图失败后底图的解码事件不得把状态误标就绪。
    base.dispatchEvent(new Event('load'));
    await nextTick();
    expect(document.body.querySelector('.load-status')?.textContent).toContain('原图加载失败');
    expect(base.classList.contains('covered')).toBe(false);
    wrapper.unmount();
  });

  it('切页时取消上一页在途原图与离屏缩略图，已有邻页缩略图不重复请求', async () => {
    const items = [fixture('a'), fixture('b'), fixture('c'), fixture('d')];
    const { wrapper } = mountPreview(items);
    const preview = usePreviewStore();

    const originalB = requestsFor('original-b-b.jpg');
    const thumbA = requestsFor('thumb-a-1024');
    const thumbB = requestsFor('thumb-b-1024');
    const thumbC = requestsFor('thumb-c-1024');
    expect(originalB).toHaveLength(1);
    expect(originalB[0].signal?.aborted).toBe(false);
    expect(thumbA).toHaveLength(1);
    expect(thumbB).toHaveLength(1);
    expect(thumbC).toHaveLength(1);
    expect(requestsFor('original-a-a.jpg')).toHaveLength(0);
    expect(requestsFor('original-c-c.jpg')).toHaveLength(0);
    expect(requestsFor('thumb-d-1024')).toHaveLength(0);

    preview.openPreview(itemKey(items[2].id, items[2].path));
    await wrapper.setProps({ item: items[2] });
    await flushPromises();
    await nextTick();

    // 上一页原图被取消；a 移出邻页后缩略图取消；b/c 的底图槽位仍在，不取消也不重新请求。
    expect(originalB[0].signal?.aborted).toBe(true);
    expect(thumbA[0].signal?.aborted).toBe(true);
    expect(thumbB[0].signal?.aborted).toBe(false);
    expect(thumbC[0].signal?.aborted).toBe(false);
    expect(requestsFor('thumb-b-1024')).toHaveLength(1);
    expect(requestsFor('thumb-c-1024')).toHaveLength(1);
    expect(apiMocks.fileUrl).toHaveBeenCalledWith('c', 'c.jpg');
    expect(apiMocks.fileUrl).not.toHaveBeenCalledWith('a', 'a.jpg');
    const originalC = requestsFor('original-c-c.jpg');
    expect(originalC).toHaveLength(1);
    expect(originalC[0].signal?.aborted).toBe(false);
    expect(requestsFor('thumb-d-1024')).toHaveLength(1);
    // 主动取消只是静默结束，状态仍是加载中而不是失败。
    expect(document.body.querySelector('.load-status')?.textContent).toContain('正在加载原图');

    await resolvePendingImages();
    document.body.querySelector<HTMLImageElement>('.track-original')?.dispatchEvent(new Event('load'));
    await nextTick();
    expect(document.body.querySelector('.load-status')).toBeNull();
    expect(requestsFor('original-b-b.jpg')).toHaveLength(1);
    expect(requestsFor('thumb-a-1024')).toHaveLength(1);
    wrapper.unmount();
  });

  it('切页时复用已加载的 1024 底图，立即铺底而不等待新原图', async () => {
    const items = [fixture('a'), fixture('b'), fixture('c'), fixture('d')];
    const { wrapper } = mountPreview(items);
    const preview = usePreviewStore();
    await resolvePendingImages();
    document.body.querySelector<HTMLImageElement>('.track-original')?.dispatchEvent(new Event('load'));
    await nextTick();
    expect(document.body.querySelector('.load-status')).toBeNull();
    expect(document.body.querySelector('.track-img:nth-child(2)')?.classList.contains('covered')).toBe(true);

    preview.openPreview(itemKey(items[2].id, items[2].path));
    await wrapper.setProps({ item: items[2] });
    await flushPromises();
    await nextTick();
    const layerImgs = [...document.body.querySelectorAll<HTMLImageElement>('.track-img')];
    // 新的当前页 c 直接显示已有 1024 底图，原图仍在加载；底图尚未被覆盖。
    expect(layerImgs[1].getAttribute('src')).toBe('blob:thumb-c-1024');
    expect(layerImgs[1].classList.contains('covered')).toBe(false);
    expect(document.body.querySelector('.load-status')?.textContent).toContain('正在加载原图');
    // 邻页 b 复用其已加载的底图（此前是当前页底图），不重新请求缩略图。
    expect(layerImgs[0].getAttribute('src')).toBe('blob:thumb-b-1024');
    expect(requestsFor('thumb-b-1024')).toHaveLength(1);
    expect(requestsFor('thumb-c-1024')).toHaveLength(1);
    expect(requestsFor('thumb-d-1024')).toHaveLength(1);
    expect(requestsFor('original-c-c.jpg')).toHaveLength(1);
    expect(requestsFor('original-b-b.jpg')).toHaveLength(1);
    expect(apiMocks.fileUrl).toHaveBeenCalledTimes(2);

    await resolvePendingImages();
    document.body.querySelector<HTMLImageElement>('.track-original')?.dispatchEvent(new Event('load'));
    await nextTick();
    expect(layerImgs[1].classList.contains('covered')).toBe(true);
    wrapper.unmount();
  });

  it('旧原图组件滞后派发的 load/error 按其发出时 key 归属，不会污染新 current 的状态', async () => {
    const items = [fixture('a'), fixture('b'), fixture('c')];
    const { wrapper } = mountPreview(items);
    const preview = usePreviewStore();
    await resolvePendingImages();
    const oldOriginal = document.body.querySelector<HTMLImageElement>('.track-original')!;
    oldOriginal.dispatchEvent(new Event('load'));
    await nextTick();
    expect(document.body.querySelector('.load-status')).toBeNull();

    preview.openPreview(itemKey(items[2].id, items[2].path));
    await wrapper.setProps({ item: items[2] });
    await flushPromises();
    await nextTick();
    expect(document.body.querySelector('img.track-original')).toBeNull();
    expect(oldOriginal.isConnected).toBe(false);
    expect(document.body.querySelector('.load-status')?.textContent).toContain('正在加载原图');

    // 旧组件已卸载，但滞后的原图事件仍可能派发；其 stateKey 是旧 key，不能命中新 current。
    oldOriginal.dispatchEvent(new Event('error'));
    await nextTick();
    expect(document.body.querySelector('.load-status')?.textContent).toContain('正在加载原图');
    expect(document.body.querySelector('.track-img:nth-child(2)')?.classList.contains('covered')).toBe(false);
    oldOriginal.dispatchEvent(new Event('load'));
    await nextTick();
    expect(document.body.querySelector('.load-status')?.textContent).toContain('正在加载原图');
    expect(document.body.querySelector('.track-img:nth-child(2)')?.classList.contains('covered')).toBe(false);

    await resolvePendingImages();
    document.body.querySelector('img.track-original')!.dispatchEvent(new Event('load'));
    await nextTick();
    expect(document.body.querySelector('.load-status')).toBeNull();
    expect(document.body.querySelector('.track-img:nth-child(2)')?.classList.contains('covered')).toBe(true);
    wrapper.unmount();
  });

  it('关闭预览时取消在途原图，不报错也不重试', async () => {
    vi.useFakeTimers();
    const { wrapper } = mountPreview();
    const originalB = requestsFor('original-b-b.jpg');
    const thumbA = requestsFor('thumb-a-1024');
    const thumbB = requestsFor('thumb-b-1024');
    const thumbC = requestsFor('thumb-c-1024');
    expect(originalB).toHaveLength(1);
    expect(originalB[0].signal?.aborted).toBe(false);

    wrapper.unmount();
    expect(originalB[0].signal?.aborted).toBe(true);
    expect(thumbA[0].signal?.aborted).toBe(true);
    expect(thumbB[0].signal?.aborted).toBe(true);
    expect(thumbC[0].signal?.aborted).toBe(true);
    await drainMicrotasks();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainMicrotasks();
    expect(requestsFor('original-b-b.jpg')).toHaveLength(1);
    expect(requestsFor('thumb-a-1024')).toHaveLength(1);
    expect(requestsFor('thumb-b-1024')).toHaveLength(1);
    expect(requestsFor('thumb-c-1024')).toHaveLength(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });

  it('仅当前视频创建原生播放器，邻页只加载海报，切页与关闭释放媒体', async () => {
    const items = [videoFixture('a'), videoFixture('b'), videoFixture('c')];
    const { wrapper } = mountPreview(items);
    const overlay = new DOMWrapper(document.body);
    let videos = [...document.body.querySelectorAll<HTMLVideoElement>('video')];
    expect(videos).toHaveLength(1);
    expect(videos[0].getAttribute('controls')).toBeNull();
    expect(document.body.querySelector('.video-controls')).not.toBeNull();
    expect(videos[0].getAttribute('playsinline')).not.toBeNull();
    expect(videos[0].getAttribute('preload')).toBe('metadata');
    expect(videos[0].getAttribute('src')).toBe('original-b-b.mp4');
    expect(document.body.querySelector('.gesture')).toBeNull();
    expect(apiMocks.fileUrl).toHaveBeenCalledTimes(1);
    expect(apiMocks.fileUrl).toHaveBeenCalledWith('b', 'b.mp4');
    await resolvePendingImages();
    const posters = [...document.body.querySelectorAll<HTMLImageElement>('img.track-img')];
    expect(posters.map((img) => img.getAttribute('src'))).toEqual(['blob:thumb-a-1024', 'blob:thumb-c-1024']);

    await videos[0].dispatchEvent(new Event('loadedmetadata'));
    await wrapper.vm.$nextTick();
    expect(document.body.querySelector('.load-status')).toBeNull();
    const previous = videos[0];
    const preview = usePreviewStore();
    preview.openPreview(itemKey(items[2].id, items[2].path));
    await wrapper.setProps({ item: items[2] });
    await wrapper.vm.$nextTick();
    expect(previous.hasAttribute('src')).toBe(false);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalled();
    videos = [...document.body.querySelectorAll<HTMLVideoElement>('video')];
    expect(videos).toHaveLength(1);
    expect(videos[0].getAttribute('src')).toBe('original-c-c.mp4');
    expect(overlay.find('.page-index').text()).toBe('3 / 3');
    const current = videos[0];
    wrapper.unmount();
    expect(current.hasAttribute('src')).toBe(false);
  });
});
