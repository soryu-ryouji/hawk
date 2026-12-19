// @vitest-environment jsdom
// 局域网预览：直接使用原图。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { DOMWrapper, mount } from '@vue/test-utils';

const apiMocks = vi.hoisted(() => ({
  fileUrl: vi.fn((id: string, path: string) => `original-${id}-${path}`),
  thumbnailUrl: vi.fn((id: string, size: number) => `thumb-${id}-${size}`),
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
import { useLibraryStore } from '@/domains/library';
import { usePreviewStore } from '@/domains/preview';
import { itemKey } from '@/domains/library';
import type { Item, SkeletonItem } from '@/shared/types';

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
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('局域网预览', () => {
  it('底部导航使用独立预留区域，不覆盖媒体与手势层', () => {
    const { wrapper } = mountPreview();
    const overlay = document.body.querySelector<HTMLElement>('.overlay');
    const pager = document.body.querySelector('.pager');
    expect(overlay?.style.getPropertyValue('--preview-footer-height')).toBe('56px');
    expect(pager?.parentElement).toBe(overlay);
    expect(pager?.closest('.swipe-track')).toBeNull();
    expect(document.body.querySelector('.gesture')?.parentElement).toBe(overlay);
    wrapper.unmount();
  });

  it('Electron 预览顶部保留窗口拖动区，位于内容之后、关闭按钮之前', () => {
    const { wrapper } = mountPreview();
    const overlay = document.body.querySelector('.overlay');
    const dragRegion = overlay?.lastElementChild?.previousElementSibling;
    expect(dragRegion?.classList.contains('preview-drag-region')).toBe(true);
    expect(dragRegion?.getAttribute('aria-hidden')).toBe('true');
    expect(overlay?.lastElementChild?.classList.contains('close')).toBe(true);
    wrapper.unmount();
  });

  it('切换缩放复用原图，加载完毕后撤去状态提示', async () => {
    const { wrapper, current } = mountPreview();

    expect(apiMocks.fileUrl).toHaveBeenCalledWith(current.id, current.path);
    const trackImages = [...document.body.querySelectorAll<HTMLImageElement>('.track-img')];
    expect(trackImages).toHaveLength(3);
    expect(trackImages.every((img) => img.getAttribute('src')?.startsWith('original-'))).toBe(true);
    const overlay = new DOMWrapper(document.body);
    await overlay.get('.track-img:nth-child(2)').trigger('load');
    expect(document.body.querySelector('.load-status')).toBeNull();
    await overlay.get('.overlay').trigger('wheel', { deltaY: 150 });
    await overlay.get('.overlay').trigger('wheel', { deltaY: -100 });
    expect(overlay.get('.image').element).toBe(trackImages[1]);
    await overlay.get('.gesture').trigger('dblclick');
    expect(overlay.find('.image').exists()).toBe(false);
    wrapper.unmount();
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
    const posters = [...document.body.querySelectorAll<HTMLImageElement>('img.track-img')];
    expect(posters.map((img) => img.getAttribute('src'))).toEqual(['thumb-a-1024', 'thumb-c-1024']);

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
