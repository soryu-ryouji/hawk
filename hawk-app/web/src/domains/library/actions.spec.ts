// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { addTagToSelected, cleanupIndex, moveSelectedToFolder, renameLibrary, restoreSelected, setPeriodicRescan, trashSelected, updateItem } from './actions';
import { itemKey } from './logic/viewLogic';
import { useLibraryStore } from './store';

const requests = vi.hoisted(() => ({
  itemDelete: vi.fn(),
  itemRestore: vi.fn(),
  itemBatchUpdate: vi.fn(),
  itemUpdate: vi.fn(),
  libraryRename: vi.fn(),
  libraryScanSet: vi.fn(),
  cleanupIndex: vi.fn(),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: requests }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  setActivePinia(createPinia());
  useLibraryStore().selection = [itemKey('a', 'a.png'), itemKey('b', 'b.png')];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// 旧请求已发出，处理响应前用同一个 store 打开新库。
function switchLibrary() {
  const store = useLibraryStore();
  store.init(
    { folderExists: () => false, tagExists: () => false, categoryExists: () => false },
    { role: 'admin', channel: 'loopback', has_library: true, exec_path: '', platform: 'windows', version: '1', lan: { active: false, peer_active: false } },
    { path: '/new', name: '新库', modification_time: 1, application_version: '1', scan: { periodic: false, interval: 60 } },
    {},
  );
  store.selection = [itemKey('c', 'c.png'), itemKey('d', 'd.png')];
}

it.each([
  ['删除', trashSelected, requests.itemDelete],
  ['还原', restoreSelected, requests.itemRestore],
] as const)('切库后停止逐位置%s，保留新库选区', async (_, run, send) => {
  const store = useLibraryStore();
  const reload = vi.spyOn(store, 'requestSkeletonReload');
  send.mockResolvedValueOnce(undefined);
  const pending = run();
  switchLibrary();
  await pending;
  expect(send).toHaveBeenCalledExactlyOnceWith('a', 'a.png');
  expect(store.selection).toEqual([itemKey('c', 'c.png'), itemKey('d', 'd.png')]);
  expect(reload).not.toHaveBeenCalled();
});

it('断开连接后忽略旧位置的删除错误，也不再处理下一位置', async () => {
  const store = useLibraryStore();
  requests.itemDelete.mockRejectedValueOnce(new Error('旧库已断开'));
  const pending = trashSelected();
  store.clearSession();
  await pending;
  expect(requests.itemDelete).toHaveBeenCalledTimes(1);
  expect(store.toast).toBeNull();
});

it('旧库单项与批量写入不回填详情、不刷新新库侧栏或选区统计', async () => {
  const store = useLibraryStore();
  const taxonomy = useTaxonomyStore();
  const apply = vi.spyOn(store.events, 'onUpdated');
  const reload = vi.spyOn(store, 'requestSkeletonReload');
  const aggregate = vi.spyOn(store, 'refreshSelectionAggregate');
  const folders = vi.spyOn(taxonomy, 'refreshFoldersSoon');
  const tags = vi.spyOn(taxonomy, 'refreshTaxonomySoon');
  requests.itemUpdate.mockResolvedValueOnce({ id: 'a', tags: [], categories: [] });
  requests.itemBatchUpdate.mockResolvedValueOnce({ updated: 1, conflicts: ['b.png'], missing_ids: [] }).mockRejectedValueOnce(new Error('旧库已断开'));
  const pending = [updateItem('a', { star: 4 }), moveSelectedToFolder('album'), addTagToSelected('标签')];
  switchLibrary();
  await Promise.all(pending);
  expect(store.toast).toBeNull();
  for (const spy of [apply, reload, aggregate, folders, tags]) expect(spy).not.toHaveBeenCalled();
});

it('逐项整理失败时只标记当前行，添加受限标签时不显示回执详情', async () => {
  const store = useLibraryStore();
  useTaxonomyStore().locks.tags = ['受限'];
  const apply = vi.spyOn(store.events, 'onUpdated');
  const invalidate = vi.spyOn(store.events, 'onInvalidated');
  const onError = vi.fn();
  requests.itemUpdate.mockRejectedValueOnce(new Error('文件已移除')).mockResolvedValueOnce({ id: 'b', tags: ['受限'], categories: [] });
  expect(await updateItem('a', { name: '新文件' }, 'a.png', onError)).toBe(false);
  expect(onError).toHaveBeenCalledExactlyOnceWith('Error: 文件已移除');
  expect(store.toast).toBeNull();
  expect(await updateItem('b', { add_tags: ['受限'] }, 'b.png', onError)).toBe(true);
  expect(invalidate).toHaveBeenCalledExactlyOnceWith(['b']);
  expect(apply).not.toHaveBeenCalled();
});

it('旧库的改名、扫描设置和清理结果不覆盖新库信息', async () => {
  const store = useLibraryStore();
  const reload = vi.spyOn(store, 'requestSkeletonReload');
  requests.libraryRename.mockResolvedValueOnce({ name: '旧库改名' });
  requests.libraryScanSet.mockResolvedValueOnce({ name: '旧库' });
  requests.cleanupIndex.mockResolvedValueOnce({ removed: 1, missing: 1 });
  const pending = Promise.all([renameLibrary('旧库改名'), setPeriodicRescan(true), cleanupIndex()]);
  switchLibrary();
  const [renamed] = await pending;
  expect(renamed).toBe(false);
  expect(store.library?.name).toBe('新库');
  expect(store.toast).toBeNull();
  expect(reload).not.toHaveBeenCalled();
});
