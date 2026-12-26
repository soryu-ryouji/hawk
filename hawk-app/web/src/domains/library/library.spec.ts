// @vitest-environment jsdom
// 主 store 的视图导航与排序偏好行为：历史栈语义、视图记忆与偏好持久化。
// 这组行为在 store 拆分子模块（libraryNavigation）时最容易回归，先固化再重构。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const mocks = vi.hoisted(() => ({
  itemSkeleton: vi.fn(() => Promise.resolve({ items: [], total_size: 0 })),
  itemList: vi.fn(() => Promise.resolve({ items: [], total: 0, offset: 0, limit: 0, total_size: 0 })),
  viewPreferences: vi.fn(() => Promise.resolve({})),
  viewPreferenceSet: vi.fn(() => Promise.resolve()),
  viewPreferenceReset: vi.fn(() => Promise.resolve()),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: mocks }));

import { useLibraryStore } from './store';

beforeEach(() => {
  setActivePinia(createPinia());
  // 该 vitest 的 jsdom 不提供 localStorage（persist.ts 已按缺失兜底），有则清空
  (globalThis as { localStorage?: Storage }).localStorage?.clear();
  for (const fn of Object.values(mocks)) {
    fn.mockClear();
  }
});

describe('筛选', () => {
  it('收展不查库，0 星和尺寸各计一组，应用相同区间不动选区', async () => {
    const store = useLibraryStore();
    store.toggleFilterBar();
    store.setQuery({ star: 0, size: { kind: 'wh', minHeight: 600, maxWidth: 1200 } });
    await Promise.resolve();
    store.select('keep');
    store.toggleFilterBar();
    store.setQuery({ size: { kind: 'wh', maxWidth: 1200, minHeight: 600, maxHeight: undefined } });
    store.setQuery({ star: 0 });
    expect(store.activeFilterCount).toBe(2);
    expect(store.filterBarVisible).toBe(false);
    expect(store.selection).toEqual(['keep']);
    expect(mocks.itemSkeleton).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ star: 0, min_height: 600, max_width: 1200, include_filter_counts: true }),
      expect.any(AbortSignal),
    );
  });

  it('清除多个条件只查一次，保留检索范围、关键词和排序', () => {
    const store = useLibraryStore();
    store.setView({ kind: 'folder', path: '海报' });
    store.setQuery({ keywords: ['夏天'], order: 'asc', color: '#123456', ext: 'png', star: 5 });
    store.filtersPinned = true;
    mocks.itemSkeleton.mockClear();
    store.resetFilters();
    store.resetFilters();
    expect(store.activeFilterCount).toBe(0);
    expect(store.filtersPinned).toBe(false);
    expect(mocks.itemSkeleton).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        folders: ['海报'],
        keywords: ['夏天'],
        order: 'asc',
        color: undefined,
        ext: undefined,
        star: undefined,
        include_filter_counts: false,
      }),
      expect.any(AbortSignal),
    );
  });

  it('普通导航清除筛选，固定和目录改名保留筛选，每次导航只查一次', () => {
    const store = useLibraryStore();
    store.resetHistory();
    store.setView({ kind: 'folder', path: 'A' });
    store.setQuery({ star: 4 });
    mocks.itemSkeleton.mockClear();
    store.correctView({ kind: 'folder', path: 'B' });
    expect(store.query.star).toBe(4);
    store.filtersPinned = true;
    store.goBack();
    expect(store.query.star).toBe(4);
    store.filtersPinned = false;
    store.goForward();
    expect(store.activeFilterCount).toBe(0);
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(3);
  });
});

describe('视图历史', () => {
  it('重复点击当前文件夹不清空选区或重新请求列表', async () => {
    const store = useLibraryStore();
    store.setView({ kind: 'folder', path: 'A' });
    await Promise.resolve();
    store.select('one');
    store.setView({ kind: 'folder', path: 'A' });
    expect(mocks.itemSkeleton).toHaveBeenCalledTimes(1);
    expect(store.selection).toEqual(['one']);
  });

  it('setView 压栈，goBack/goForward 在栈内移动', () => {
    const store = useLibraryStore();
    store.setView({ kind: 'folder', path: 'A' });
    store.setView({ kind: 'category', name: 'C' });
    expect(store.view).toEqual({ kind: 'category', name: 'C' });
    expect(store.canGoBack).toBe(true);
    expect(store.canGoForward).toBe(false);

    store.goBack();
    expect(store.view).toEqual({ kind: 'folder', path: 'A' });
    expect(store.canGoForward).toBe(true);

    store.goForward();
    expect(store.view).toEqual({ kind: 'category', name: 'C' });
  });

  it('历史中间切换视图截断前进分支', () => {
    const store = useLibraryStore();
    store.setView({ kind: 'folder', path: 'A' });
    store.setView({ kind: 'folder', path: 'B' });
    store.goBack();
    store.setView({ kind: 'tag', name: 'T' });
    expect(store.canGoForward).toBe(false);

    store.goForward(); // 无前进项：原地不动
    expect(store.view).toEqual({ kind: 'tag', name: 'T' });
  });

  it('correctView 就地修正当前条目，不新增历史', () => {
    const store = useLibraryStore();
    store.setView({ kind: 'folder', path: 'A' });
    store.correctView({ kind: 'folder', path: 'A2' });
    expect(store.view).toEqual({ kind: 'folder', path: 'A2' });

    store.goBack(); // 历史仅一条：不移动
    expect(store.view).toEqual({ kind: 'folder', path: 'A2' });
  });
});

describe('排序偏好', () => {
  it('切库后旧的保存失败不向新库回读排序，也不弹出错误', async () => {
    const store = useLibraryStore();
    mocks.viewPreferenceSet.mockRejectedValueOnce(new Error('断线'));
    store.setView({ kind: 'folder', path: 'A' });
    store.setQuery({ orderBy: 'name' });
    store.clearSession();
    await Promise.resolve();
    expect(mocks.viewPreferences).not.toHaveBeenCalled();
    expect(store.toast).toBeNull();
  });

  it('setQuery 按当前视图 scope 持久化排序', () => {
    const store = useLibraryStore();
    store.setView({ kind: 'folder', path: 'A' });
    store.setQuery({ orderBy: 'name', order: 'asc' });
    expect(store.viewPrefs['folder:A']).toEqual({ order_by: 'name', order: 'asc' });
    expect(mocks.viewPreferenceSet).toHaveBeenCalledWith('folder:A', 'name', 'asc');
  });

  it('resetSort 删除当前 scope 偏好', () => {
    const store = useLibraryStore();
    store.setView({ kind: 'folder', path: 'A' });
    store.setQuery({ orderBy: 'name', order: 'asc' });
    store.resetSort();
    expect(store.viewPrefs['folder:A']).toBeUndefined();
    expect(mocks.viewPreferenceReset).toHaveBeenCalledWith('folder:A');
  });

  it('无排序记忆语义的视图（全部素材）不写偏好', () => {
    const store = useLibraryStore();
    store.setQuery({ orderBy: 'name', order: 'asc' });
    expect(mocks.viewPreferenceSet).not.toHaveBeenCalled();
  });
});
