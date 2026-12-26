// @vitest-environment jsdom
import { beforeEach, it, expect, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useLibraryStore } from './store';

const backend = vi.hoisted(() => ({
  aiSearch: vi.fn(),
  runPlugin: vi.fn(),
  itemSkeleton: vi.fn(async (_query: unknown) => ({ items: [] as import('@/shared/types').SkeletonItem[], total_size: 0 })),
  itemList: vi.fn(async () => ({ items: [], total: 0 })),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: backend }));
vi.mock('@/shared/lib/platform', () => ({ hasShell: true, shell: backend }));
beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

it('普通浏览隐藏文件夹、分类与标签，提交关键词或排序搜索后不排除，清空后恢复', async () => {
  const store = useLibraryStore();
  store.setGlobalFilter({ folders: ['隐藏'], categories: ['归档'], tags: ['背景'] });
  const hidden = { exclude_folders: ['隐藏'], exclude_categories: ['归档'], exclude_tags: ['背景'] };
  store.searchText = '蓝色';
  store.setQuery({ star: 3 });
  expect(backend.itemSkeleton).toHaveBeenLastCalledWith(expect.objectContaining(hidden), expect.any(AbortSignal));
  store.submitSearch();
  expect(backend.itemSkeleton).toHaveBeenLastCalledWith(expect.objectContaining({ keywords: ['蓝色'], star: 3 }), expect.any(AbortSignal));
  const lastParams = () => backend.itemSkeleton.mock.calls.at(-1)!;
  for (const key of Object.keys(hidden)) expect(lastParams()[0]).not.toHaveProperty(key);
  backend.aiSearch.mockResolvedValueOnce(['a']);
  await store.searchRanked({ text: '风景' }, '风景');
  for (const key of Object.keys(hidden)) expect(lastParams()[0]).not.toHaveProperty(key);
  store.searchText = '';
  store.submitSearch();
  expect(backend.itemSkeleton).toHaveBeenLastCalledWith(expect.objectContaining(hidden), expect.any(AbortSignal));
});
it('按文件夹筛选候选，按相似度排序骨架，详情只查询窗口内的候选', async () => {
  const store = useLibraryStore();
  store.setView({ kind: 'folder', path: '海报' });
  backend.aiSearch.mockResolvedValueOnce(['b', 'a']);
  backend.itemSkeleton.mockResolvedValueOnce({
    items: [{ id: 'b', path: 'b.png', width: 1, height: 1, star: 1, size: 1, resource_kind: 'image' }],
    total_size: 1,
  });
  await store.searchRanked({ text: '蓝色的正方形' }, '蓝色的正方形');
  expect(backend.aiSearch).toHaveBeenCalledWith({ text: '蓝色的正方形' }, expect.objectContaining({ folders: ['海报'] }));
  expect(backend.itemSkeleton).toHaveBeenLastCalledWith(expect.objectContaining({ ids: ['b', 'a'], order_by: 'ids' }), expect.any(AbortSignal));
  await store.ensureWindow(0, 1);
  expect(backend.itemList).toHaveBeenCalledWith(expect.objectContaining({ ids: ['b'], order_by: 'ids', folders: ['海报'] }), expect.any(AbortSignal));
  store.setQuery({ ext: 'png', star: 0 });
  store.resetFilters();
  expect(backend.itemSkeleton).toHaveBeenLastCalledWith(
    expect.objectContaining({ ids: ['b', 'a'], order_by: 'ids', ext: undefined, star: undefined }),
    expect.any(AbortSignal),
  );
  expect(store.searchText).toBe('蓝色的正方形');
  store.searchText = '';
  store.submitSearch();
  expect(store.ranked).toBeNull();
  expect(backend.itemSkeleton).toHaveBeenLastCalledWith(expect.objectContaining({ ids: undefined, order_by: 'modification_time' }), expect.any(AbortSignal));
});
it('旧搜索结果不会覆盖后一次输入，切换视图也会取消进行中的请求', async () => {
  const store = useLibraryStore();
  let resolve!: (ids: string[]) => void;
  backend.aiSearch.mockImplementationOnce(() => new Promise((done) => (resolve = done)));
  const first = store.searchRanked({ id: 'a' }, '相似图片');
  backend.aiSearch.mockResolvedValueOnce([]);
  await store.searchRanked({ text: '云' }, '云');
  resolve(['obsolete']);
  await first;
  expect(store.ranked?.ids).toEqual([]);
  backend.aiSearch.mockImplementationOnce(() => new Promise((done) => (resolve = done)));
  const pending = store.searchRanked({ text: '雨' }, '雨');
  store.setView({ kind: 'tag', name: '春天' });
  resolve(['stale']);
  await pending;
  expect(store.ranked).toBeNull();
  expect(store.rankingBusy).toBe(false);
});
it('外部搜索命令收到当前视图范围，沿用列表排序，不依赖 AI 服务', async () => {
  const store = useLibraryStore();
  store.setView({ kind: 'tag', name: '设计' });
  store.role = 'editor';
  const request = { plugin: 'studio.orientation', command: 'ratio', input: '16:9' };
  backend.runPlugin.mockResolvedValueOnce(['b', 'a']);
  await store.searchRanked(request, '画幅助手 · 16:9');
  expect(backend.runPlugin).toHaveBeenCalledWith({ ...request, view: expect.objectContaining({ tags: ['设计'] }) });
  expect(backend.aiSearch).not.toHaveBeenCalled();
  expect(store.ranked?.source).toBe('studio.orientation');
  expect(backend.itemSkeleton).toHaveBeenLastCalledWith(expect.objectContaining({ order_by: 'ids', ids: ['b', 'a'] }), expect.any(AbortSignal));
});
it('直连用户也能从网格发起相似图搜索', async () => {
  const store = useLibraryStore();
  store.role = 'editor';
  backend.aiSearch.mockResolvedValueOnce(['b']);
  await store.searchRanked({ id: 'a' }, '相似图片');
  expect(backend.aiSearch).toHaveBeenCalledWith({ id: 'a' }, expect.any(Object));
  expect(store.ranked?.ids).toEqual(['b']);
});
