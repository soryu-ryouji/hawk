// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { api } from '@/shared/api/endpoints';
import type { ItemListResult } from '@/shared/types';
import { itemKey } from './logic/viewLogic';
import { useLibraryStore } from './store';

vi.mock('@/shared/api/endpoints', () => ({ api: { itemSkeleton: vi.fn(), itemList: vi.fn(), itemAggregate: vi.fn() } }));

const skeleton = vi.mocked(api.itemSkeleton);
const list = vi.mocked(api.itemList);

function rows(...ids: string[]): ItemListResult {
  const items = ids.map((id) => ({
    id,
    path: `${id}.png`,
    paths: [`${id}.png`],
    name: id,
    ext: 'png',
    resource_kind: 'image' as const,
    width: 100,
    height: 80,
    size: 10,
    modification_time: 1,
    star: 0,
    folders: [],
    tags: [],
    categories: [],
    palette: [],
  }));
  return { items, total: items.length, total_size: 10 * items.length, offset: 0, limit: items.length };
}

// 即使客户端取消了请求，也模拟旧响应已经在途中。
function delayedRows() {
  let resolve!: (result: ItemListResult) => void;
  const promise = new Promise<ItemListResult>((done) => (resolve = done));
  return { promise, send: (...ids: string[]) => resolve(rows(...ids)) };
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.useFakeTimers();
  skeleton.mockReset().mockResolvedValue(rows());
  list.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

it('换库立即清空旧内容、选区和统计，旧请求与待处理事件不能回填', async () => {
  const store = useLibraryStore();
  store.query.ext = 'png';
  skeleton.mockResolvedValueOnce({ ...rows('a', 'b'), filter_counts: { stars: [2, 0, 0, 0, 0, 0], extensions: { png: 2 } } });
  await store.resetList();
  list.mockResolvedValueOnce(rows('a'));
  await store.ensureWindow(0, 1);
  store.select(itemKey('a', 'a.png'));

  const oldRows = delayedRows();
  const oldDetails = delayedRows();
  skeleton.mockReturnValueOnce(oldRows.promise);
  list.mockReturnValueOnce(oldDetails.promise);
  const refresh = store.reloadSkeleton();
  const viewport = store.ensureWindow(1, 2);
  store.events.onItemsAdded([]);

  store.init(
    { folderExists: () => false, tagExists: () => false, categoryExists: () => false },
    { role: 'admin', channel: 'loopback', has_library: true, exec_path: '', platform: 'windows', version: '1', lan: { active: false, peer_active: false } },
    { path: '/new', name: '新库', modification_time: 1, application_version: '1', scan: { periodic: false, interval: 60 } },
    {},
  );
  expect(store.skeleton).toEqual([]);
  expect(store.details.size).toBe(0);
  expect(store.selection).toEqual([]);
  expect(store.totalSize).toBe(0);
  expect(store.filterCounts.extensions).toEqual({});
  expect(store.windowLoading).toBe(false);
  expect(skeleton.mock.calls.at(-1)?.[1]?.aborted).toBe(true);
  expect(list.mock.calls.at(-1)?.[1]?.aborted).toBe(true);

  oldRows.send('a', 'b');
  oldDetails.send('b');
  await Promise.all([refresh, viewport]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(skeleton).toHaveBeenCalledTimes(2);
  expect(store.total).toBe(0);
  expect(store.details.size).toBe(0);
});

it('单项失效取消多选聚合，迟到的共有标签不可回填', async () => {
  const store = useLibraryStore();
  store.skeleton = rows('a', 'b').items;
  store.selectAll();
  const aggregate = vi.mocked(api.itemAggregate);
  aggregate.mockResolvedValueOnce({ common_tags: ['受限'], common_categories: [] });
  const pending = store.refreshSelectionAggregate();
  store.events.onInvalidated(['b']);
  expect(aggregate.mock.calls.at(-1)?.[1]?.aborted).toBe(true);
  await pending;
  expect(store.selection).toEqual([itemKey('a', 'a.png')]);
  expect(store.selectionAggregate).toBeNull();
});

it('旧视图重载时收到新增事件，切目录后不得补查或提前结束新目录的加载', async () => {
  const store = useLibraryStore();
  const old = delayedRows();
  const current = delayedRows();
  skeleton.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const refresh = store.reloadSkeleton();
  store.events.onItemsAdded([]);
  await vi.advanceTimersByTimeAsync(250);
  store.setView({ kind: 'folder', path: 'new' });
  old.send('old');
  await refresh;
  await vi.advanceTimersByTimeAsync(1000);
  expect(skeleton).toHaveBeenCalledTimes(2);
  expect(store.loading).toBe(true);
  expect(store.total).toBe(0);

  current.send('new/a');
  await vi.advanceTimersByTimeAsync(0);
  expect(store.skeleton.map((row) => row.id)).toEqual(['new/a']);
  expect(store.loading).toBe(false);
});

it('失效事件与两个重叠视口相遇时，旧响应只能补齐仍可读的邻居', async () => {
  const store = useLibraryStore();
  store.skeleton = rows('a', 'b', 'c').items;
  const old = delayedRows();
  list.mockReturnValueOnce(old.promise).mockResolvedValueOnce(rows('c'));
  const first = store.ensureWindow(0, 2);
  store.events.onInvalidated(['b']);
  const second = store.ensureWindow(1, 3);
  old.send('a', 'b');
  await Promise.all([first, second]);
  expect(list.mock.calls[1][0].ids).toEqual(['c']);
  expect([...store.details.values()].map((item) => item.id).sort()).toEqual(['a', 'c']);
  expect(store.windowLoading).toBe(false);
});

it('同一素材连续失效，第一轮重查结果不能提前恢复详情读取', async () => {
  const store = useLibraryStore();
  store.skeleton = rows('a').items;
  const first = delayedRows();
  const second = delayedRows();
  skeleton.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  list.mockResolvedValue(rows('a'));
  store.events.onInvalidated(['a']);
  await vi.advanceTimersByTimeAsync(250);
  store.events.onInvalidated(['a']);
  first.send('a');
  await vi.advanceTimersByTimeAsync(250);
  await store.ensureWindow(0, 1);
  expect(list).not.toHaveBeenCalled();
  second.send('a');
  await vi.advanceTimersByTimeAsync(0);
  await store.ensureWindow(0, 1);
  expect(store.details.size).toBe(1);
});

it('后台旧快照不覆盖新评分，不丢失详情或重复查询', async () => {
  const store = useLibraryStore();
  store.skeleton = rows('a').items;
  const key = itemKey('a', 'a.png');
  store.details.set(key, rows('a').items[0]);
  const old = delayedRows();
  skeleton.mockReturnValueOnce(old.promise);
  const refresh = store.reloadSkeleton();
  store.events.onUpdated({ ...rows('a').items[0], star: 5 });
  old.send('a', 'b');
  await refresh;
  await vi.advanceTimersByTimeAsync(1000);
  expect(store.skeleton.map((row) => row.star)).toEqual([5, 0]);
  expect(store.details.get(key)?.star).toBe(5);
  expect(skeleton).toHaveBeenCalledTimes(1);
});

it('删除后旧快照和失败重试均不能让原卡片回到列表', async () => {
  const store = useLibraryStore();
  store.skeleton = rows('a', 'b').items;
  store.totalSize = 20;
  store.selectAll();
  const old = delayedRows();
  skeleton.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error('断线'));
  const refresh = store.reloadSkeleton();
  store.events.onRemoved('a');
  old.send('a', 'b');
  await refresh;
  await vi.advanceTimersByTimeAsync(250);
  expect(store.skeleton.map((row) => row.id)).toEqual(['b']);
  expect(store.selection).toEqual([itemKey('b', 'b.png')]);
  expect(store.totalSize).toBe(10);
});

it('失效时立即撤下卡片，查询后只恢复仍然可读且未改选的位置', async () => {
  const store = useLibraryStore();
  store.skeleton = rows('a', 'b').items;
  store.select(itemKey('a', 'a.png'));
  skeleton.mockResolvedValue(rows('a', 'b'));
  list.mockResolvedValue(rows('a'));
  store.events.onInvalidated(['a']);
  expect(store.selection).toEqual([]);
  expect(store.skeleton.map((row) => row.id)).toEqual(['b']);
  await vi.advanceTimersByTimeAsync(250);
  expect(store.primarySelected?.id).toBe('a');
  expect(list.mock.calls[0][0].ids).toEqual(['a']);
  store.events.onInvalidated(['a']);
  store.select(itemKey('b', 'b.png'));
  await vi.advanceTimersByTimeAsync(250);
  expect(store.selection).toEqual([itemKey('b', 'b.png')]);
});

it('视口请求可跨过无关的后台刷新，旧查询结束也不会误删同 id 的新请求', async () => {
  const store = useLibraryStore();
  store.skeleton = rows('a').items;
  const old = delayedRows();
  const fresh = delayedRows();
  list.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  skeleton.mockResolvedValue(rows('a', 'b'));
  const first = store.ensureWindow(0, 1);
  await store.reloadSkeleton();
  const overlap = store.ensureWindow(0, 1);
  expect(list).toHaveBeenCalledTimes(1);
  await store.resetList();
  const second = store.ensureWindow(0, 1);
  old.send('a');
  await Promise.all([first, overlap]);
  expect(store.details.size).toBe(0);
  expect(store.windowLoading).toBe(true);
  fresh.send('a');
  await second;
  expect(store.details.size).toBe(1);
  expect(store.windowLoading).toBe(false);
});

it('两个 Pinia 实例只使用各自的锁入口和隐藏事件处理器', async () => {
  const first = useLibraryStore();
  const firstTaxonomy = useTaxonomyStore();
  firstTaxonomy.locks.folders = ['private'];
  const secondPinia = createPinia();
  const second = useLibraryStore(secondPinia);
  const secondTaxonomy = useTaxonomyStore(secondPinia);

  first.setView({ kind: 'folder', path: 'private' });
  first.events.onGlobalFilterChanged({ folders: [], categories: [], tags: ['隐藏'] });
  second.setView({ kind: 'folder', path: 'private' });
  await vi.advanceTimersByTimeAsync(0);
  expect(first.lockedView).toEqual({ dimension: 'folder', name: 'private' });
  expect(second.lockedView).toBeNull();
  expect(firstTaxonomy.isHidden('tag', '隐藏')).toBe(true);
  expect(secondTaxonomy.isHidden('tag', '隐藏')).toBe(false);
  expect(skeleton).toHaveBeenCalledTimes(1);
});
