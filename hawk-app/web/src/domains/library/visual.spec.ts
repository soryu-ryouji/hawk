// @vitest-environment jsdom
import { beforeEach, it, expect, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useLibraryStore } from './store';

const backend = vi.hoisted(() => ({
  aiSearch: vi.fn(),
  itemSkeleton: vi.fn(async () => ({ items: [] as import('@/shared/types').SkeletonItem[], total_size: 0 })),
  itemList: vi.fn(async () => ({ items: [], total: 0 })),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: backend }));
vi.mock('@/shared/lib/platform', () => ({ hasShell: true, shell: backend }));
beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

it('先按文件夹筛选候选，再让骨架与分页详情按同一组相似度排序', async () => {
  const store = useLibraryStore();
  store.setView({ kind: 'folder', path: '海报' });
  backend.aiSearch.mockResolvedValueOnce(['b', 'a']);
  backend.itemSkeleton.mockResolvedValueOnce({ items: [{ id: 'b', path: 'b.png', width: 1, height: 1, star: 1, size: 1 }], total_size: 1 });
  await store.findVisual({ text: '蓝色的正方形' }, '蓝色的正方形');
  expect(backend.aiSearch).toHaveBeenCalledWith({ text: '蓝色的正方形' }, expect.objectContaining({ folders: ['海报'] }));
  expect(backend.itemSkeleton).toHaveBeenLastCalledWith(expect.objectContaining({ ids: ['b', 'a'], order_by: 'ids' }));
  await store.ensureWindow(0, 1);
  expect(backend.itemList).toHaveBeenCalledWith(expect.objectContaining({ ids: ['b', 'a'], order_by: 'ids' }));
  store.searchText = '';
  store.submitSearch();
  expect(store.visual).toBeNull();
  expect(backend.itemSkeleton).toHaveBeenLastCalledWith(expect.objectContaining({ ids: undefined, order_by: 'modification_time' }));
});
it('旧搜索结果不会覆盖后一次输入，切换视图也会取消进行中的请求', async () => {
  const store = useLibraryStore();
  let resolve!: (ids: string[]) => void;
  backend.aiSearch.mockImplementationOnce(() => new Promise((done) => (resolve = done)));
  const first = store.findVisual({ id: 'a' }, '相似图片');
  backend.aiSearch.mockResolvedValueOnce([]);
  await store.findVisual({ text: '云' }, '云');
  resolve(['obsolete']);
  await first;
  expect(store.visual?.ids).toEqual([]);
  backend.aiSearch.mockImplementationOnce(() => new Promise((done) => (resolve = done)));
  const pending = store.findVisual({ text: '雨' }, '雨');
  store.setView({ kind: 'tag', name: '春天' });
  resolve(['stale']);
  await pending;
  expect(store.visual).toBeNull();
  expect(store.visualBusy).toBe(false);
});
it('远程连接不调用本地索引', async () => {
  const store = useLibraryStore();
  store.role = 'editor';
  await store.findVisual({ id: 'a' }, '相似图片');
  expect(backend.aiSearch).not.toHaveBeenCalled();
});
