// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, ref } from 'vue';
import App from './App.vue';
import { useLibraryStore, itemKey } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { usePreviewStore } from '@/domains/preview';
import { api } from '@/shared/api/endpoints';
import { addUnlockTicket, ApiError, clearUnlockTickets, unlockHeaderValue, unlockQueryValue } from '@/shared/api/client';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { shell } from '@/shared/lib/platform';
import type { Item } from '@/shared/types';

vi.mock('./boot', () => ({ useBoot: () => ({ phase: ref('ready') }) }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  setActivePinia(createPinia());
  vi.useFakeTimers();
});

afterEach(() => {
  clearUnlockTickets();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('关窗到托盘后清空所有维度票据、旧列表和预览，原视图重新要求密码', async () => {
  const subscribe = vi.spyOn(shell, 'onCloseToTray');
  const wrapper = shallowMount(App);
  const close = subscribe.mock.calls[0][0];
  const library = useLibraryStore();
  const taxonomy = useTaxonomyStore();
  const preview = usePreviewStore();
  const menu = useContextMenu();
  const item = { id: 'a', path: '私密/内部/a.png', width: 100, height: 100, star: 0, size: 100, resource_kind: 'image' } as Item;
  const key = itemKey(item.id, item.path);
  library.view = { kind: 'folder', path: '私密/内部' };
  library.skeleton = [item];
  library.details.set(key, item);
  preview.openPreview(key);
  preview.openEditor(item);
  menu.open([{ label: '编辑图片' }], new MouseEvent('contextmenu'));
  taxonomy.locks = { folders: ['私密'], categories: ['参考'], tags: ['风景'] };
  addUnlockTicket('folder', '私密', 'a');
  addUnlockTicket('category', '参考', 'b');
  addUnlockTicket('tag', '风景', 'c');
  const reload = vi.spyOn(api, 'itemSkeleton').mockRejectedValueOnce(new ApiError('LOCKED', '已锁定', 403));

  const closing = close();
  expect(unlockHeaderValue()).toBeNull();
  expect(unlockQueryValue()).toBeNull();
  expect(library.skeleton).toEqual([]);
  expect(library.details.size).toBe(0);
  expect(library.selection).toEqual([]);
  await nextTick();
  expect(preview.previewId).toBeNull();
  expect(preview.editorTarget).toBeNull();
  expect(menu.state.visible).toBe(false);
  expect(reload).toHaveBeenCalledWith(expect.objectContaining({ folders: ['私密/内部'] }));
  expect(library.lockedView).toEqual({ dimension: 'folder', name: '私密' });
  await vi.advanceTimersByTimeAsync(50);
  await closing;
  wrapper.unmount();
});

it('关窗时尚未返回的密码验证不能在后台解锁；无锁时不打断普通浏览', async () => {
  const taxonomy = useTaxonomyStore();
  const reload = vi.spyOn(api, 'itemSkeleton');
  vi.spyOn(api, 'lockUnlock').mockResolvedValueOnce({ unlock_token: 'late' });
  const pending = taxonomy.unlock('tag', '风景', 'pw');
  taxonomy.relockAll();
  expect(await pending).toBe(false);
  expect(unlockHeaderValue()).toBeNull();
  expect(reload).not.toHaveBeenCalled();
  taxonomy.lockDialog = { mode: 'change', dimension: 'tag', name: '风景' };
  expect(taxonomy.relockAll()).toBe(true);
  expect(taxonomy.lockDialog).toBeNull();
  expect(taxonomy.relockAll()).toBe(false);
});
