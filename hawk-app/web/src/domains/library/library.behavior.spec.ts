// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { watch } from 'vue';

const mocks = vi.hoisted(() => ({
  itemSkeleton: vi.fn((): Promise<{ items: import('@/shared/types').SkeletonItem[]; total_size: number }> => Promise.resolve({ items: [], total_size: 0 })),
  itemList: vi.fn(
    (): Promise<{
      items: import('@/shared/types').Item[];
      total: number;
      offset: number;
      limit: number;
      total_size: number;
    }> => Promise.resolve({ items: [], total: 0, offset: 0, limit: 0, total_size: 0 }),
  ),
  itemDetail: vi.fn((): Promise<import('@/shared/types').Item> => Promise.reject(new Error('detail 不应被调用'))),
  itemUpdate: vi.fn((_id: string, _patch: Record<string, unknown>, _path?: string): Promise<import('@/shared/types').Item> =>
    Promise.reject(new Error('itemUpdate 不应被调用')),
  ),
  itemBatchUpdate: vi.fn(
    (
      _ids: string[],
      _patch: { add_categories?: string[]; add_tags?: string[]; star?: number },
    ): Promise<{ updated: number; missing_ids: string[]; conflicts: string[] }> => Promise.resolve({ updated: 0, missing_ids: [], conflicts: [] }),
  ),
  itemAggregate: vi.fn((_ids: string[]): Promise<{ common_tags: string[]; common_categories: string[] }> =>
    Promise.resolve({ common_tags: [], common_categories: [] }),
  ),
  appStatus: vi.fn((): Promise<Pick<import('@/shared/api/schema').components['schemas']['TaskStatus'], 'thumbnail' | 'index'>> =>
    Promise.resolve({ thumbnail: { pending: 0, active: 0, active_resources: [] }, index: { pending: 0, active: 0 } }),
  ),
  itemDelete: vi.fn((_id: string, _path?: string): Promise<void> => Promise.resolve()),
  itemRestore: vi.fn((_id: string, _path?: string): Promise<void> => Promise.resolve()),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: mocks }));

import { useLibraryStore } from './store';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { trashSelected, setStarForSelected, addCategoryToSelected, moveSelectedToFolder, updateItem } from './actions';
import { itemKey } from './logic/viewLogic';
import type { Item, LibraryInfo, SkeletonItem } from '@/shared/types';

// ---- 夹具 ----

function skel(id: string, path: string, size = 100): SkeletonItem {
  return { id, path, size, star: 0, width: 100, height: 80, resource_kind: 'image' };
}

function detail(id: string, path: string, over: Partial<Item> = {}): Item {
  return {
    annotation: null,
    categories: [],
    ext: 'png',
    folders: [],
    height: 80,
    id,
    modification_time: 1,
    name: `${id}.png`,
    palette: [],
    path,
    paths: [path],
    size: 100,
    star: 0,
    tags: [],
    url: null,
    width: 100,
    resource_kind: 'image',
    ...over,
  };
}

const libraryInfo: LibraryInfo = {
  name: '库',
  path: '/lib',
  item_count: 0,
  total_size: 0,
  scan: { periodic: false, interval_seconds: 0 },
} as unknown as LibraryInfo; // 仅锁定 library.updated 分支的写入，字段以事件负载为准

/** 手动 resolve 的延迟响应（竞争测试用） */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const hooks = {
  refreshTaxonomy: vi.fn(),
  refreshFolders: vi.fn(),
  refreshFoldersForStructure: vi.fn(),
  onGlobalFilterChanged: vi.fn(),
  onLocksChanged: vi.fn(),
  onLockedView: vi.fn(),
  currentLock: () => null,
};

beforeEach(() => {
  setActivePinia(createPinia());
  vi.useFakeTimers();
  for (const fn of Object.values(mocks)) fn.mockClear();
  hooks.refreshTaxonomy.mockClear();
  hooks.refreshFolders.mockClear();
  hooks.refreshFoldersForStructure.mockClear();
  useLibraryStore().registerTaxonomyHooks(hooks);
});

afterEach(() => {
  vi.useRealTimers();
});

// ---- SSE 清理与指示 ----

describe('素材与任务事件', () => {
  it('item.trashed 清理该 hash 全部位置（details/skeleton/selection）并防抖重载', async () => {
    const store = useLibraryStore();
    const kA = itemKey('a', 'a.png');
    const kB = itemKey('b', 'b.png');
    store.skeleton = [skel('a', 'a.png'), skel('b', 'b.png')];
    store.details = new Map([
      [kA, detail('a', 'a.png')],
      [kB, detail('b', 'b.png')],
    ]);
    store.selection = [kA, kB];

    store.events.onTrashed('a');

    expect(store.skeleton.map((s) => s.id)).toEqual(['b']);
    expect([...store.details.keys()]).toEqual([kB]);
    expect(store.selection).toEqual([kB]);
    expect(mocks.itemSkeleton).not.toHaveBeenCalled(); // 防抖期内未发请求
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(1); // 兜底重载（含回收站视图进入语义）
  });

  it('task.progress 建立与归零缩略图/索引指示', () => {
    const store = useLibraryStore();
    store.events.onTaskProgress({
      task: 'thumbnail',
      pending: 2,
      active: 1,
      active_resources: [{ id: 'a', name: 'a.png', path: 'source/a.png' }],
    });
    expect(store.taskBacklog).toEqual({ pending: 2, active: 1, activeResources: [{ id: 'a', name: 'a.png', path: 'source/a.png' }] });
    store.events.onTaskProgress({ task: 'thumbnail', pending: 0, active: 0, active_resources: [] });
    expect(store.taskBacklog).toBeNull();

    store.events.onTaskProgress({ task: 'index', pending: 1, active: 0, phase: 'scan', processed: 5, total: 10, active_resources: [] });
    expect(store.indexProgress).toEqual({ pending: 1, active: 0, phase: 'scan', processed: 5, total: 10 });
    store.events.onTaskProgress({ task: 'index', pending: 26, active: 0, active_resources: [] });
    expect(store.indexProgress).toBeNull();
  });

  it('重连按任务分别对齐，缩略图进度不影响遗漏的索引归零', async () => {
    const store = useLibraryStore();
    const index = { pending: 0, active: 1, phase: 'hash', processed: 5, total: 10 };
    const thumbnail = { pending: 0, active: 0, active_resources: [] };
    store.events.onTaskProgress({ task: 'index', ...index, active_resources: [] });
    const sync = store.syncTaskStatus();
    store.events.onTaskProgress({ task: 'thumbnail', pending: 26, active: 0, active_resources: [] });
    await sync;
    expect(store.indexProgress).toBeNull();
    expect(store.taskBacklog?.pending).toBe(26);
    mocks.appStatus.mockResolvedValueOnce({ index, thumbnail });
    const next = store.syncTaskStatus();
    store.events.onTaskProgress({ task: 'index', ...index, processed: 8, active_resources: [] });
    await next;
    expect(store.indexProgressText).toContain('8 / 10');
    expect(store.taskBacklog).toBeNull();
  });

  it('连接后对齐缩略图状态，更新的 SSE 帧优先于旧 status 响应', async () => {
    const store = useLibraryStore();
    mocks.appStatus.mockResolvedValueOnce({
      index: { pending: 0, active: 0 },
      thumbnail: { pending: 1, active: 1, active_resources: [{ id: 'a', name: 'a.png', path: 'source/a.png' }] },
    });
    await store.syncTaskStatus();
    expect(store.taskBacklog?.activeResources[0]?.path).toBe('source/a.png');

    const stale = deferred<Awaited<ReturnType<typeof mocks.appStatus>>>();
    mocks.appStatus.mockReturnValueOnce(stale.promise);
    const syncing = store.syncTaskStatus();
    store.events.onTaskProgress({ task: 'thumbnail', pending: 0, active: 0, active_resources: [] });
    stale.resolve({
      index: { pending: 0, active: 0 },
      thumbnail: { pending: 1, active: 1, active_resources: [{ id: 'a', name: 'a.png', path: 'source/a.png' }] },
    });
    await syncing;
    expect(store.taskBacklog).toBeNull();
  });

  it('多次状态对齐只采纳最新请求', async () => {
    const store = useLibraryStore();
    const first = deferred<Awaited<ReturnType<typeof mocks.appStatus>>>();
    const second = deferred<Awaited<ReturnType<typeof mocks.appStatus>>>();
    mocks.appStatus.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const firstSync = store.syncTaskStatus();
    const secondSync = store.syncTaskStatus();

    second.resolve({ index: { pending: 0, active: 0 }, thumbnail: { pending: 0, active: 1, active_resources: [{ id: 'b', name: 'b.png', path: 'new.png' }] } });
    await secondSync;
    expect(store.taskBacklog?.activeResources[0]?.id).toBe('b');

    first.resolve({ index: { pending: 0, active: 0 }, thumbnail: { pending: 0, active: 1, active_resources: [{ id: 'a', name: 'a.png', path: 'old.png' }] } });
    await firstSync;
    expect(store.taskBacklog?.activeResources[0]?.id).toBe('b');
  });

  it('library.updated 就地对齐库信息', () => {
    const store = useLibraryStore();
    store.events.onLibraryUpdated({ ...libraryInfo, name: '改名后的库' });
    expect(store.library?.name).toBe('改名后的库');
    expect(mocks.itemSkeleton).not.toHaveBeenCalled(); // 不触发列表重载
  });
});

// ---- SSE hooks 转发与防抖 ----

describe('SSE hooks 转发', () => {
  it('items.added 转发 taxonomy 双钩子并防抖重载骨架', async () => {
    const store = useLibraryStore();
    store.events.onItemsAdded([]);
    expect(hooks.refreshTaxonomy).toHaveBeenCalledTimes(1);
    expect(hooks.refreshFolders).toHaveBeenCalledTimes(1);
    expect(mocks.itemSkeleton).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(1);
  });

  it('folder.changed 以结构事件刷新目录树，不重载骨架', async () => {
    const store = useLibraryStore();
    store.events.onFolderChanged('external');
    expect(hooks.refreshFoldersForStructure).toHaveBeenCalledTimes(1);
    expect(hooks.refreshFolders).not.toHaveBeenCalled();
    expect(hooks.refreshTaxonomy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).not.toHaveBeenCalled();
  });

  it('item.invalidated 重查骨架并清除该素材旧详情，不影响其他素材', async () => {
    const store = useLibraryStore();
    const movedKey = itemKey('a', 'source/a.png');
    const otherLocationKey = itemKey('a', 'other/a.png');
    const keptKey = itemKey('b', 'source/b.png');
    store.skeleton = [skel('a', 'source/a.png'), skel('a', 'other/a.png'), skel('b', 'source/b.png')];
    store.details = new Map([
      [movedKey, detail('a', 'source/a.png')],
      [otherLocationKey, detail('a', 'other/a.png')],
      [keptKey, detail('b', 'source/b.png')],
    ]);
    store.selection = [movedKey, otherLocationKey, keptKey];
    store.events.onTaskProgress({
      task: 'thumbnail',
      pending: 0,
      active: 2,
      active_resources: [
        { id: 'a', name: 'a.png', path: 'source/a.png' },
        { id: 'b', name: 'b.png', path: 'source/b.png' },
      ],
    });
    mocks.itemSkeleton.mockResolvedValueOnce({ items: [skel('a', 'other/a.png'), skel('b', 'source/b.png')], total_size: 200 });

    store.events.onInvalidated(['a', 'c']);
    await vi.advanceTimersByTimeAsync(200);

    expect(store.skeleton.map((item) => item.path)).toEqual(['other/a.png', 'source/b.png']);
    expect([...store.details.keys()]).toEqual([keptKey]);
    expect(store.selection).toEqual([otherLocationKey, keptKey]);
    expect(hooks.refreshTaxonomy).toHaveBeenCalledTimes(1);
    expect(hooks.refreshFolders).toHaveBeenCalledTimes(1);
    expect(store.taskBacklog?.activeResources).toEqual([{ id: 'b', name: 'b.png', path: 'source/b.png' }]);
  });
});

// ---- applyUpdatedItems 编排（详情合并 / 位置重拉 / 重载判定） ----

describe('applyUpdatedItems 编排', () => {
  it('一批更新只发布一次骨架，重复 id 按事件顺序同步所有位置', () => {
    const store = useLibraryStore();
    const original = [skel('a', 'a.png'), skel('b', 'b.png'), skel('a', 'copy.png'), skel('c', 'c.png')];
    store.skeleton = original;
    const paths = ['a.png', 'copy.png'];
    const copyKey = itemKey('a', 'copy.png');
    store.details.set(copyKey, detail('a', 'copy.png', { paths }));
    const publish = vi.fn();
    const stop = watch(() => store.skeleton, publish, { flush: 'sync' });
    store.events.onItemsUpdated([
      detail('a', 'a.png', { paths, star: 3 }),
      detail('b', 'b.png', { width: 500, star: 5 }),
      detail('a', 'a.png', { paths, star: 0 }),
    ]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(store.skeleton.map((s) => s.star)).toEqual([0, 5, 0, 0]);
    expect(store.details.get(copyKey)?.star).toBe(0);
    expect(store.skeleton[1].width).toBe(500);
    expect(original[1].width).toBe(100);
    expect(store.skeleton[3]).toBe(original[3]);
    store.events.onItemsUpdated([detail('a', 'a.png', { paths }), detail('b', 'b.png', { width: 500, star: 5 })]);
    expect(publish).toHaveBeenCalledTimes(1);
    stop();
  });

  it('批量移动合并侧栏计数、文件夹与列表刷新', async () => {
    const store = useLibraryStore();
    store.skeleton = [skel('a', 'a.png'), skel('b', 'b.png')];
    store.events.onItemsUpdated([detail('a', 'sub/a.png'), detail('b', 'sub/b.png')]);
    expect(hooks.refreshTaxonomy).toHaveBeenCalledTimes(1);
    expect(hooks.refreshFolders).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(1);
  });

  it('移动后不再向旧路径请求详情，防抖重载骨架', async () => {
    const store = useLibraryStore();
    const kA = itemKey('a', 'a.png');
    store.skeleton = [skel('a', 'a.png')];
    store.details = new Map([[kA, detail('a', 'a.png')]]);

    // 事件载荷主位置已变为 b.png（paths 变化 → locationSetChanged）
    store.events.onUpdated(detail('a', 'moved/b.png', { paths: ['moved/b.png'] }));

    expect(mocks.itemDetail).not.toHaveBeenCalled();
    expect(store.details.get(kA)?.paths).toEqual(['moved/b.png']); // 内容级字段已合并
    expect(hooks.refreshTaxonomy).toHaveBeenCalledTimes(1); // 根目录等智能计数可能变化
    expect(hooks.refreshFolders).toHaveBeenCalledTimes(1); // 文件夹树计数可能变化
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(1); // 位置集变化必重载
  });

  it('单条移动到文件夹：刷新文件夹树与侧栏计数', async () => {
    const store = useLibraryStore();
    const kA = itemKey('a', 'a.png');
    store.skeleton = [skel('a', 'a.png')];
    store.details = new Map([[kA, detail('a', 'a.png')]]);
    mocks.itemUpdate.mockResolvedValueOnce(detail('a', 'target/a.png', { paths: ['target/a.png'], folders: ['target'] }));
    const taxonomy = useTaxonomyStore();
    const refreshTaxonomySoon = vi.spyOn(taxonomy, 'refreshTaxonomySoon');
    const refreshFoldersSoon = vi.spyOn(taxonomy, 'refreshFoldersSoon');

    await updateItem('a', { folder_path: 'target' }, 'a.png');

    expect(refreshTaxonomySoon).toHaveBeenCalledTimes(1);
    expect(refreshFoldersSoon).toHaveBeenCalledTimes(1);
  });

  it('单条移入锁内后不把服务端回显的目标位置合并到公开卡片', async () => {
    const store = useLibraryStore();
    const taxonomy = useTaxonomyStore();
    taxonomy.locks.folders = ['private'];
    const apply = vi.spyOn(store.events, 'onUpdated');
    const invalidate = vi.spyOn(store.events, 'onInvalidated');
    mocks.itemUpdate.mockResolvedValueOnce(detail('a', 'private/a.png', { paths: ['private/a.png'], folders: ['private'] }));
    await updateItem('a', { folder_path: 'private' }, 'a.png');
    expect(apply).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledWith(['a']);
  });

  it('多位置变更时只重拉仍存在且事件未覆盖的位置', () => {
    const store = useLibraryStore();
    const paths = ['first.png', 'second.png', 'removed.png'];
    store.skeleton = paths.map((path) => skel('a', path));
    store.details = new Map(paths.map((path) => [itemKey('a', path), detail('a', path)]));
    mocks.itemDetail.mockResolvedValueOnce(detail('a', 'second.png'));
    store.events.onItemsUpdated([detail('a', 'first.png', { paths: ['first.png', 'second.png'] })]);
    expect(mocks.itemDetail).toHaveBeenCalledExactlyOnceWith('a', 'second.png', expect.any(AbortSignal));
  });

  it('评分变化：就地补丁骨架与详情，不重载（无过滤视图）', async () => {
    const store = useLibraryStore();
    const kA = itemKey('a', 'a.png');
    store.skeleton = [skel('a', 'a.png')];
    store.details = new Map([[kA, detail('a', 'a.png')]]);

    store.events.onUpdated(detail('a', 'a.png', { star: 5 }));

    expect(store.skeleton[0].star).toBe(5);
    expect(store.details.get(kA)?.star).toBe(5);
    expect(mocks.itemDetail).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).not.toHaveBeenCalled(); // 骨架已补丁，无需重载
  });

  it('批量改星后合并一次重查，移出不再符合评分的素材和选区', async () => {
    const store = useLibraryStore();
    store.query.star = 5;
    store.skeleton = ['a', 'b', 'c'].map((id) => ({ ...skel(id, id), star: 5 }));
    store.selectAll();
    mocks.itemSkeleton.mockResolvedValueOnce({ items: [store.skeleton[2]], total_size: 100 });
    store.events.onItemsUpdated([detail('a', 'a', { star: 3 }), detail('b', 'b', { star: 4 })]);
    expect(mocks.itemSkeleton).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ star: 5 }), expect.any(AbortSignal));
    expect(store.selection).toEqual([itemKey('c', 'c')]);
  });

  it('按星级排序时，未加载详情的素材改星也要重新排序', async () => {
    const store = useLibraryStore();
    store.query.orderBy = 'star';
    store.skeleton = [skel('a', 'a'), skel('b', 'b')];
    store.events.onUpdated(detail('b', 'b', { star: 4 }));
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ order_by: 'star' }), expect.any(AbortSignal));
  });

  it('按颜色筛选时只在色值集合改变后重查', async () => {
    const store = useLibraryStore();
    store.query.color = '#ff0000';
    store.skeleton = [skel('a', 'a')];
    const red = { color: '#ff0000', percentage: 90 };
    store.details.set(itemKey('a', 'a'), detail('a', 'a', { palette: [red] }));
    store.events.onUpdated(detail('a', 'a', { palette: [{ ...red, percentage: 85 }] }));
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).not.toHaveBeenCalled();
    store.events.onUpdated(detail('a', 'a', { palette: [] }));
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ color: '#ff0000' }), expect.any(AbortSignal));
  });

  it('选区未变时，其他设备改标签也要刷新共有标签，旧请求不能覆盖结果', async () => {
    const store = useLibraryStore();
    store.skeleton = [skel('a', 'a.png'), skel('b', 'b.png')];
    store.details.set(itemKey('a', 'a.png'), detail('a', 'a.png'));
    const stale = deferred<Awaited<ReturnType<typeof mocks.itemAggregate>>>();
    mocks.itemAggregate.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ common_tags: ['共享'], common_categories: [] });
    store.selectAll();
    await vi.advanceTimersByTimeAsync(201);
    store.events.onUpdated(detail('a', 'a.png', { tags: ['共享'] }));
    stale.resolve({ common_tags: ['旧'], common_categories: [] });
    await vi.advanceTimersByTimeAsync(1);
    expect(store.selectionAggregate).toBeNull();
    await vi.advanceTimersByTimeAsync(201);
    expect(store.selectionAggregate?.tags).toEqual(['共享']);
  });

  it('分类维度变化：转发 taxonomy 钩子', () => {
    const store = useLibraryStore();
    const kA = itemKey('a', 'a.png');
    store.skeleton = [skel('a', 'a.png')];
    store.details = new Map([[kA, detail('a', 'a.png')]]);

    store.events.onUpdated(detail('a', 'a.png', { tags: ['新标签'] }));
    expect(hooks.refreshTaxonomy).toHaveBeenCalledTimes(1);
  });
});

// ---- 加载竞争（切换查询与合并请求） ----

describe('选择锚点', () => {
  it('同一素材的不同位置能跨过锚点收缩和反选，焦点不依赖已下载的详情', () => {
    const store = useLibraryStore();
    const keys = ['a', 'b', 'c', 'd'].map((path) => itemKey('same', path));
    store.skeleton = ['a', 'b', 'c', 'd'].map((path) => skel('same', path));
    store.select(keys[1]);
    store.select(keys[3], 'range');
    expect(store.selection).toEqual(keys.slice(1));
    store.select(keys[2], 'range');
    expect(store.selection).toEqual(keys.slice(1, 3));
    store.select(keys[0], 'range');
    expect(store.selection).toEqual(keys.slice(0, 2));
    expect(store.activeKey).toBe(keys[0]);
    store.clearSelection();
    store.select(keys[3], 'range');
    expect(store.selection).toEqual([keys[3]]);
  });
});

describe('加载竞争', () => {
  it('滚动和预览共享未返回的详情请求，只新增缺口，等所有数据可用后返回', async () => {
    const store = useLibraryStore();
    store.skeleton = ['a', 'b', 'c'].map((id) => skel(id, id));
    const pending = deferred<Awaited<ReturnType<typeof mocks.itemList>>>();
    mocks.itemList.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ items: [detail('c', 'c')], total: 3, offset: 2, limit: 1, total_size: 300 });
    const first = store.ensureWindow(0, 2);
    const done = vi.fn();
    const second = store.ensureWindow(1, 3).then(done);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.itemList).toHaveBeenNthCalledWith(2, expect.objectContaining({ ids: ['c'], offset: 0, limit: 1 }), expect.any(AbortSignal));
    expect(store.details.size).toBe(1);
    expect(done).not.toHaveBeenCalled();
    // 实时更新比旧的列表响应先到，不能被覆盖
    store.events.onUpdated(detail('b', 'b', { star: 4 }));
    pending.resolve({ items: [detail('a', 'a'), detail('b', 'b')], total: 3, offset: 0, limit: 2, total_size: 300 });
    await Promise.all([first, second]);
    await store.ensureWindow(0, 3);
    expect(store.details.size).toBe(3);
    expect(store.details.get(itemKey('b', 'b'))?.star).toBe(4);
    expect(mocks.itemList).toHaveBeenCalledTimes(2);
    expect(store.windowLoading).toBe(false);
  });

  it('不同窗口请求同一内容的两个位置时共用一次请求，实时评分覆盖旧结果但保留各自文件名和时间', async () => {
    const store = useLibraryStore();
    const paths = ['a.png', 'copy.png'];
    store.skeleton = paths.map((path) => skel('a', path));
    const pending = deferred<Awaited<ReturnType<typeof mocks.itemList>>>();
    mocks.itemList.mockReturnValueOnce(pending.promise);
    const copy = store.ensureWindow(1, 2);
    const original = store.ensureWindow(0, 1);
    expect(mocks.itemList).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ids: ['a'], limit: 2 }), expect.any(AbortSignal));

    const a = detail('a', paths[0], { paths });
    const b = detail('a', paths[1], { paths, name: 'copy.png', modification_time: 2 });
    store.events.onUpdated({ ...a, star: 4 });
    expect(store.details.get(itemKey('a', paths[0]))?.star).toBe(4);
    pending.resolve({ items: [a, b], total: 2, offset: 0, limit: 2, total_size: 200 });
    await Promise.all([copy, original]);
    expect(store.details.get(itemKey('a', paths[0]))).toEqual({ ...a, star: 4 });
    expect(store.details.get(itemKey('a', paths[1]))).toEqual({ ...b, star: 4 });
    expect(store.windowLoading).toBe(false);
  });

  it('多位置共享的请求失败后，从任一位置重试都能补齐全部详情', async () => {
    const store = useLibraryStore();
    const paths = ['a.png', 'copy.png'];
    store.skeleton = paths.map((path) => skel('a', path));
    const items = paths.map((path) => detail('a', path, { paths }));
    mocks.itemList.mockRejectedValueOnce(new Error('断线')).mockResolvedValueOnce({ items, total: 2, offset: 0, limit: 2, total_size: 200 });
    await Promise.all([store.ensureWindow(0, 1), store.ensureWindow(1, 2)]);
    expect(mocks.itemList).toHaveBeenCalledTimes(1);
    expect(store.windowLoading).toBe(false);
    await store.ensureWindow(1, 2);
    expect(store.details.size).toBe(2);
    expect(mocks.itemList).toHaveBeenCalledTimes(2);
  });

  it('离散缺口只发一次请求，同内容多位置预留足够的返回条数', async () => {
    const store = useLibraryStore();
    store.skeleton = [skel('a', 'a'), skel('b', 'b'), skel('c', 'c'), skel('b', 'copy'), skel('d', 'd')];
    store.details.set(itemKey('c', 'c'), detail('c', 'c'));
    await store.ensureWindow(2, 5);
    expect(mocks.itemList).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ids: ['b', 'd'], order_by: 'ids', offset: 0, limit: 3 }),
      expect.any(AbortSignal),
    );
  });

  it('失败后再次进入窗口可以重试', async () => {
    const store = useLibraryStore();
    store.skeleton = [skel('a', 'a')];
    mocks.itemList
      .mockRejectedValueOnce(new Error('断线'))
      .mockResolvedValueOnce({ items: [detail('a', 'a')], total: 1, offset: 0, limit: 1, total_size: 100 });
    await store.ensureWindow(0, 1);
    expect(store.windowLoading).toBe(false);
    await store.ensureWindow(0, 1);
    expect(store.details.size).toBe(1);
    expect(mocks.itemList).toHaveBeenCalledTimes(2);
  });
  it('主动 resetList 在等待远程响应前立即清除上一视图内容与锁占位', async () => {
    const store = useLibraryStore();
    const key = itemKey('old', 'old.png');
    store.skeleton = [skel('old', 'old.png')];
    store.details = new Map([[key, detail('old', 'old.png')]]);
    store.totalSize = 100;
    store.lockedView = { dimension: 'folder', name: '旧文件夹' };
    const pending = deferred<{ items: SkeletonItem[]; total_size: number }>();
    mocks.itemSkeleton.mockImplementationOnce(() => pending.promise);

    const request = store.resetList();
    expect(store.skeleton).toEqual([]);
    expect(store.details.size).toBe(0);
    expect(store.totalSize).toBe(0);
    expect(store.lockedView).toBeNull();
    expect(store.loading).toBe(true);

    pending.resolve({ items: [], total_size: 0 });
    await request;
    expect(store.loading).toBe(false);
  });

  it('resetList 只取骨架，完整详情由实际视口 ensureWindow 按需补拉', async () => {
    const store = useLibraryStore();
    mocks.itemSkeleton.mockResolvedValueOnce({ items: [skel('a', 'a.png')], total_size: 100 });

    await store.resetList();
    expect(mocks.itemList).not.toHaveBeenCalled();
    expect(store.details.size).toBe(0);

    mocks.itemList.mockResolvedValueOnce({ items: [detail('a', 'a.png')], total: 1, offset: 0, limit: 1, total_size: 100 });
    await store.ensureWindow(0, 1);
    expect(mocks.itemList).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, limit: 1 }), expect.any(AbortSignal));
    expect(store.details.size).toBe(1);
  });

  it('resetList 丢弃过期响应（期间又发起的重载使旧结果作废）', async () => {
    const store = useLibraryStore();
    const d1 = deferred<{ items: SkeletonItem[]; total_size: number }>();
    const d2 = deferred<{ items: SkeletonItem[]; total_size: number }>();
    mocks.itemSkeleton.mockImplementationOnce(() => d1.promise).mockImplementationOnce(() => d2.promise);

    const p1 = store.resetList();
    const p2 = store.resetList();
    d1.resolve({ items: [skel('old', 'old.png')], total_size: 1 });
    await p1;

    expect(store.loading).toBe(true); // 旧请求完成不能提前撤掉新请求加载态
    expect(store.skeleton).toEqual([]); // 旧响应也不回填上一视图
    d2.resolve({ items: [skel('new', 'new.png')], total_size: 1 });
    await p2;

    expect(store.skeleton.map((s) => s.id)).toEqual(['new']); // 旧响应被版本守卫丢弃
    expect(store.loading).toBe(false);
  });

  it('后台 reload 接替 reset 时由最新请求结束整表加载态', async () => {
    const store = useLibraryStore();
    const resetPending = deferred<{ items: SkeletonItem[]; total_size: number }>();
    const reloadPending = deferred<{ items: SkeletonItem[]; total_size: number }>();
    mocks.itemSkeleton.mockImplementationOnce(() => resetPending.promise).mockImplementationOnce(() => reloadPending.promise);

    const resetting = store.resetList();
    const reloading = store.reloadSkeleton();
    resetPending.resolve({ items: [skel('old', 'old.png')], total_size: 1 });
    await resetting;
    expect(store.loading).toBe(true);

    reloadPending.resolve({ items: [skel('current', 'current.png')], total_size: 1 });
    await reloading;
    expect(store.skeleton.map((s) => s.id)).toEqual(['current']);
    expect(store.loading).toBe(false);
  });

  it('编辑后骨架先于详情拿到正确尺寸时只补查落后的条目', async () => {
    const store = useLibraryStore();
    const edited = detail('new', 'album/copy.png', { width: 64, height: 96 });
    const key = itemKey(edited.id, edited.path);
    const other = detail('old', 'original.png');
    store.details.set(key, { ...edited, width: 0, height: 0 });
    store.details.set(itemKey(other.id, other.path), other);
    mocks.itemSkeleton.mockResolvedValueOnce({ items: [edited, other], total_size: 200 });
    await store.reloadSkeleton();
    expect(store.details.has(key)).toBe(false);
    expect(store.skeleton[0].width).toBe(64);
    mocks.itemList.mockResolvedValueOnce({ items: [edited], total: 1, offset: 0, limit: 1, total_size: 100 });
    await store.ensureWindow(0, 2);
    expect(mocks.itemList).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ids: ['new'] }), expect.any(AbortSignal));
    expect(store.details.get(key)).toMatchObject({ width: 64, height: 96 });
  });

  it('ensureWindow 丢弃骨架版本变化后的窗口响应', async () => {
    const store = useLibraryStore();
    store.skeleton = [skel('a', 'a.png'), skel('b', 'b.png')];
    const d = deferred<{ items: Item[]; total: number; offset: number; limit: number; total_size: number }>();
    mocks.itemList.mockImplementationOnce(() => d.promise);

    const win = store.ensureWindow(0, 2);
    // 窗口请求在途时骨架重载（版本自增），窗口结果应作废
    store.skeleton = [skel('a2', 'x.png')];
    await store.reloadSkeleton();
    d.resolve({ items: [detail('z', 'z.png')], total: 1, offset: 0, limit: 2, total_size: 1 });
    await win;

    expect(store.details.size).toBe(0); // z 未入缓存；重载也清掉了旧 key
    expect(store.windowLoading).toBe(false);
  });

  it('reloadSkeleton in-flight 合并：重载进行中再来一轮只补跑一次', async () => {
    const store = useLibraryStore();
    const d1 = deferred<{ items: SkeletonItem[]; total_size: number }>();
    const d2 = deferred<{ items: SkeletonItem[]; total_size: number }>();
    mocks.itemSkeleton.mockImplementationOnce(() => d1.promise).mockImplementationOnce(() => d2.promise);

    void store.reloadSkeleton(); // 第一轮在途
    void store.reloadSkeleton(); // 置脏标记，不并发发请求
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(1);

    d1.resolve({ items: [], total_size: 0 });
    await vi.advanceTimersByTimeAsync(0); // 微任务推进：第一轮收尾后补跑脏轮
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(2);
    d2.resolve({ items: [], total_size: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(2); // 无更多脏标记，不第三轮
  });
});

// ---- 写操作 ----

describe('写操作', () => {
  it('trashSelected 逐位置失败不中断，完成后清选择集并防抖重载', async () => {
    const store = useLibraryStore();
    const kA = itemKey('a', 'a.png');
    const kB = itemKey('b', 'b.png');
    store.skeleton = [skel('a', 'a.png'), skel('b', 'b.png')];
    store.selection = [kA, kB];
    mocks.itemDelete.mockImplementationOnce(() => Promise.reject(new Error('占用中'))).mockImplementationOnce(() => Promise.resolve());

    await trashSelected();

    expect(mocks.itemDelete).toHaveBeenCalledTimes(2); // 第一个失败不中断第二个
    expect(mocks.itemDelete).toHaveBeenNthCalledWith(1, 'a', 'a.png');
    expect(mocks.itemDelete).toHaveBeenNthCalledWith(2, 'b', 'b.png');
    expect(store.selection).toEqual([]);
    expect(store.toast).toBe('Error: 占用中'); // 普通错误走 String(e) 口径（ApiError 才有翻译）
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(1);
  });

  it('评分成功不弹提示', async () => {
    const store = useLibraryStore();
    store.skeleton = [skel('a', 'a.png')];
    store.selection = [itemKey('a', 'a.png')];
    mocks.itemBatchUpdate.mockResolvedValueOnce({ updated: 1, missing_ids: [], conflicts: [] });

    await setStarForSelected(5);

    expect(mocks.itemBatchUpdate).toHaveBeenCalledWith(['a'], { star: 5 });
    expect(store.toast).toBeNull();
  });

  it('部分移动失败只列出前 3 个同名冲突和未处理数量', async () => {
    const store = useLibraryStore();
    store.skeleton = Array.from('abcdefg', (id) => skel(id, id + '.png'));
    store.selectAll();
    mocks.itemBatchUpdate.mockResolvedValueOnce({
      updated: 1,
      missing_ids: ['e', 'f'],
      conflicts: ['a.png', 'b.png', 'c.png', 'd.png'],
    });

    await moveSelectedToFolder('target');

    expect(store.toast).toBe('a.png、b.png、c.png 等 4 个：目标文件夹已存在同名文件，2 个未处理');
  });

  it('拖入锁定文件夹：收不到 SSE 也会移除旧卡片和选中态，保留同名冲突的位置', async () => {
    const store = useLibraryStore();
    useTaxonomyStore().locks = { folders: ['private'], categories: [], tags: [] };
    const moved = skel('a', 'source/a.png');
    const kept = skel('a', 'source/b.png');
    const keptKey = itemKey(kept.id, kept.path);
    store.skeleton = [moved, kept];
    store.details = new Map(store.skeleton.map(({ id, path }) => [itemKey(id, path), detail(id, path)]));
    store.selectAll();
    mocks.itemBatchUpdate.mockResolvedValueOnce({ updated: 1, missing_ids: [], conflicts: ['b.png'] });
    mocks.itemSkeleton.mockResolvedValueOnce({ items: [kept], total_size: kept.size });

    await moveSelectedToFolder('private');
    await vi.advanceTimersByTimeAsync(200);

    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(1);
    expect(store.skeleton).toEqual([kept]);
    expect([...store.details.keys()]).toEqual([keptKey]);
    expect(store.selection).toEqual([keptKey]);
  });

  it('批量移动：全部同名冲突时显示具体原因且不误报为已移动', async () => {
    const store = useLibraryStore();
    store.skeleton = [skel('a', 'source/a.png')];
    store.selection = [itemKey('a', 'source/a.png')];
    mocks.itemBatchUpdate.mockResolvedValueOnce({
      updated: 0,
      missing_ids: [],
      conflicts: ['a.png'],
    });
    const taxonomy = useTaxonomyStore();
    const refreshTaxonomySoon = vi.spyOn(taxonomy, 'refreshTaxonomySoon');
    const refreshFoldersSoon = vi.spyOn(taxonomy, 'refreshFoldersSoon');

    await moveSelectedToFolder('target');

    expect(mocks.itemBatchUpdate).toHaveBeenCalledWith(['a'], { paths: ['source/a.png'], folder_path: 'target' });
    expect(store.toast).toBe('a.png：目标文件夹已存在同名文件');
    expect(refreshTaxonomySoon).toHaveBeenCalledTimes(1);
    expect(refreshFoldersSoon).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.itemSkeleton).not.toHaveBeenCalled();
  });

  it('addCategoryToSelected：已加载详情中已有该分类的 id 不重复提交', async () => {
    const store = useLibraryStore();
    const kA = itemKey('a', 'a.png');
    const kB = itemKey('b', 'b.png');
    store.skeleton = [skel('a', 'a.png'), skel('b', 'b.png')];
    store.details = new Map([[kA, detail('a', 'a.png', { categories: ['品牌'] })]]);
    store.selection = [kA, kB];
    // 拆分后分类维度刷新走 taxonomy 的防抖公共入口（与 SSE hooks 同一函数），Spy 在调用源上
    const refreshSoon = vi.spyOn(useTaxonomyStore(), 'refreshTaxonomySoon');

    await addCategoryToSelected('品牌');

    expect(mocks.itemBatchUpdate).toHaveBeenCalledWith(['b'], { add_categories: ['品牌'] }); // a 已有该分类被过滤
    expect(refreshSoon).toHaveBeenCalledTimes(1);
  });
});
