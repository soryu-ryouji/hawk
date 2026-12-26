// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { defineComponent, h, useTemplateRef } from 'vue';

const apiMocks = vi.hoisted(() => ({
  itemBatchUpdate: vi.fn(() => Promise.resolve({ updated: 1, conflicts: [], missing_ids: [] })),
  itemAggregate: vi.fn(() => Promise.resolve({ tags: [], categories: [] })),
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

function press(key: string, options: KeyboardEventInit = {}, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  setActivePinia(createPinia());
  apiMocks.itemBatchUpdate.mockClear();
  apiMocks.itemDelete.mockClear();
  apiMocks.itemRestore.mockClear();
  clipboardMocks.copyImageToClipboard.mockClear();
});

afterEach(() => {
  useContextMenu().close();
  document.body.innerHTML = '';
});

describe('评分快捷键', () => {
  it('网格多选按内容去重，数字 1–5 评分，0 清除', () => {
    const store = useLibraryStore();
    const wrapper = mount(ShortcutHost, { attachTo: document.body });
    expect(press('1').defaultPrevented).toBe(false);
    store.selection = [itemKey('a', 'a.jpg'), itemKey('a', '副本/a.jpg'), itemKey('b', 'b.jpg')];
    for (const star of [1, 2, 3, 4, 5, 0]) {
      expect(press(String(star)).defaultPrevented).toBe(true);
      expect(apiMocks.itemBatchUpdate).toHaveBeenLastCalledWith(['a', 'b'], { star });
    }
    expect(apiMocks.itemBatchUpdate).toHaveBeenCalledTimes(6);
    store.clearSelection();
    wrapper.unmount();
  });

  it('预览只对当前项生效，过期预览不会修改网格选区', () => {
    const store = useLibraryStore();
    const item = fixture('a');
    const key = itemKey(item.id, item.path);
    store.skeleton = [skeleton(item)];
    store.details.set(key, item);
    const wrapper = mount(ShortcutHost, { attachTo: document.body });
    usePreviewStore().openPreview(key);
    store.selection = [itemKey('b', 'b.jpg')];
    press('4');
    expect(apiMocks.itemBatchUpdate).toHaveBeenCalledWith(['a'], { star: 4 });
    store.skeleton = [];
    expect(press('3').defaultPrevented).toBe(false);
    expect(apiMocks.itemBatchUpdate).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('不截获修饰键、长按重复、输入法、输入控件或浮层内按键', () => {
    const store = useLibraryStore();
    store.select(itemKey('a', 'a.jpg'));
    const wrapper = mount(ShortcutHost, { attachTo: document.body });
    for (const key of ['shiftKey', 'metaKey', 'altKey', 'ctrlKey', 'repeat', 'isComposing']) {
      expect(press('2', { [key]: true }).defaultPrevented).toBe(false);
    }
    expect(press('6').defaultPrevented).toBe(false);
    const controls = document.createElement('div');
    controls.innerHTML =
      '<textarea></textarea><input><select></select><button><span></span></button><div role="button"></div><div contenteditable="true"></div>';
    document.body.append(controls);
    for (const control of controls.querySelectorAll('*')) {
      expect(press('0', {}, control).defaultPrevented).toBe(false);
    }
    controls.setAttribute('aria-modal', 'true');
    press('4');
    controls.remove();
    useContextMenu().open([], new MouseEvent('contextmenu'));
    press('3');
    expect(apiMocks.itemBatchUpdate).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('只读、受限写、锁定及回收站不允许评分', () => {
    const store = useLibraryStore();
    store.select(itemKey('a', 'a.jpg'));
    const wrapper = mount(ShortcutHost, { attachTo: document.body });
    store.viewerMode = true;
    press('1');
    store.viewerMode = false;
    store.limitedWrite = true;
    press('2');
    store.limitedWrite = false;
    store.lockedView = { dimension: 'folder', name: '私密' };
    press('3');
    store.lockedView = null;
    store.view = { kind: 'trash' };
    press('4');
    expect(apiMocks.itemBatchUpdate).not.toHaveBeenCalled();
    wrapper.unmount();
  });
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
