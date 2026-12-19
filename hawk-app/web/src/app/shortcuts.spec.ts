// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { defineComponent, h, useTemplateRef } from 'vue';

const apiMocks = vi.hoisted(() => ({
  itemDelete: vi.fn((_id: string, _path?: string): Promise<void> => Promise.resolve()),
  itemRestore: vi.fn((_id: string, _path?: string): Promise<void> => Promise.resolve()),
}));
const clipboardMocks = vi.hoisted(() => ({ copyImageToClipboard: vi.fn(() => Promise.resolve()) }));
vi.mock('@/shared/api/endpoints', () => ({ api: apiMocks }));
vi.mock('@/shared/lib/clipboard', () => clipboardMocks);

import { useContextMenu } from '@/shared/composables/useContextMenu';
import { useShortcuts } from './shortcuts';
import { itemKey, useLibraryStore } from '@/domains/library';
import { usePreviewStore } from '@/domains/preview';
import type { Item, SkeletonItem } from '@/shared/types';

const ShortcutHost = defineComponent({
  setup() {
    useShortcuts(useTemplateRef('grid'));
    return () => h('div');
  },
});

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

function press(key: string) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

beforeEach(() => {
  setActivePinia(createPinia());
  apiMocks.itemDelete.mockClear();
  apiMocks.itemRestore.mockClear();
  clipboardMocks.copyImageToClipboard.mockClear();
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('预览快捷键', () => {
  it('Esc 逐层关闭菜单、预览、选择，弹窗或菜单内的 Delete 不删除素材', () => {
    const store = useLibraryStore();
    const preview = usePreviewStore();
    const menu = useContextMenu();
    const item = fixture('a');
    const key = itemKey(item.id, item.path);
    store.skeleton = [skeleton(item)];
    store.details.set(key, item);
    const wrapper = mount(ShortcutHost, { attachTo: document.body });
    preview.openPreview(key);
    menu.open([], new MouseEvent('contextmenu'));
    press('Delete');
    press('Escape');
    expect(menu.state.visible).toBe(false);
    expect(preview.previewId).toBe(key);
    press('Escape');
    expect(preview.previewId).toBeNull();
    expect(store.selection).toEqual([key]);
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.append(dialog);
    press('Delete');
    expect(apiMocks.itemDelete).not.toHaveBeenCalled();
    dialog.remove();
    press('Escape');
    expect(store.selection).toEqual([]);
    wrapper.unmount();
  });
  it('左右切换同步网格选择，Delete 删除当前预览并显示下一张', async () => {
    const store = useLibraryStore();
    const preview = usePreviewStore();
    const items = [fixture('a'), fixture('b'), fixture('c')];
    store.skeleton = items.map(skeleton);
    store.details = new Map(items.map((item) => [itemKey(item.id, item.path), item]));
    const wrapper = mount(ShortcutHost, { attachTo: document.body });

    preview.openPreview(itemKey('a', 'a.jpg'));
    press('ArrowRight');
    expect(preview.previewId).toBe(itemKey('b', 'b.jpg'));
    expect(store.selection).toEqual([itemKey('b', 'b.jpg')]);

    press('Delete');
    await vi.waitFor(() => expect(preview.previewId).toBe(itemKey('c', 'c.jpg')));

    expect(apiMocks.itemDelete).toHaveBeenCalledTimes(1);
    expect(apiMocks.itemDelete).toHaveBeenCalledWith('b', 'b.jpg');
    expect(store.selection).toEqual([itemKey('c', 'c.jpg')]);
    wrapper.unmount();
  });

  it('Ctrl/Cmd+C 只复制图片，视频保留默认复制行为', () => {
    const store = useLibraryStore();
    const preview = usePreviewStore();
    const image = fixture('image');
    const video = { ...fixture('video'), resource_kind: 'video' as const };
    store.skeleton = [skeleton(image), skeleton(video)];
    store.details = new Map([
      [itemKey(image.id, image.path), image],
      [itemKey(video.id, video.path), video],
    ]);
    const wrapper = mount(ShortcutHost, { attachTo: document.body });
    preview.openPreview(itemKey(video.id, video.path));
    const videoEvent = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(videoEvent);
    expect(videoEvent.defaultPrevented).toBe(false);
    expect(clipboardMocks.copyImageToClipboard).not.toHaveBeenCalled();
    preview.openPreview(itemKey(image.id, image.path));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(clipboardMocks.copyImageToClipboard).toHaveBeenCalledWith(image);
    wrapper.unmount();
  });

  it('焦点在视频上时空格仍关闭预览', () => {
    const store = useLibraryStore();
    const preview = usePreviewStore();
    const video = { ...fixture('video'), resource_kind: 'video' as const };
    store.skeleton = [skeleton(video)];
    store.details.set(itemKey(video.id, video.path), video);
    const wrapper = mount(ShortcutHost, { attachTo: document.body });
    preview.openPreview(itemKey(video.id, video.path));
    const player = document.createElement('video');
    document.body.append(player);
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    player.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(true);
    expect(preview.previewId).toBeNull();
    wrapper.unmount();
  });
});
