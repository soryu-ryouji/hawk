// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { hasUnlockTicket, setUnlockTicket } from '@/shared/api/client';
import { useLibraryStore } from '@/domains/library';

window.matchMedia =
  window.matchMedia ??
  ((query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }) as MediaQueryList);

const mocks = vi.hoisted(() => ({
  categoryList: vi.fn(() => Promise.resolve([])),
  tagList: vi.fn(() => Promise.resolve([])),
  libraryCounts: vi.fn(),
  folderList: vi.fn(),
  lockList: vi.fn(),
  lockUnlock: vi.fn(),
  globalFilterList: vi.fn(),
  tagDelete: vi.fn(),
  itemSkeleton: vi.fn(),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: mocks }));

import { useTaxonomyStore } from './store';

function counts(root: number) {
  return { root, all: root + 1, untagged: 1, uncategorized: 2, trash: 3 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

describe('分类会话', () => {
  const folder = { path: '', name: '旧库', children: [], count: 1, modification_time: 1 };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('断开后立即撤下锁和侧栏，旧读取与解锁结果不能写回', async () => {
    const taxonomy = useTaxonomyStore();
    const library = useLibraryStore();
    taxonomy.folders = folder;
    taxonomy.categories = [{ name: '分类', count: 1 }];
    taxonomy.tagList = [{ name: '标签', count: 1 }];
    taxonomy.allCount = 9;
    taxonomy.locks.folders = ['private'];
    taxonomy.lockDialog = { mode: 'unlock', dimension: 'folder', name: 'private' };
    setUnlockTicket('old');
    mocks.folderList.mockResolvedValueOnce(folder);
    mocks.libraryCounts.mockResolvedValueOnce(counts(99));
    mocks.globalFilterList.mockResolvedValueOnce({ folders: ['old'], tags: [], categories: [] });
    mocks.lockList.mockResolvedValueOnce({ folders: ['private'], tags: [], categories: [], unlocked: false });
    mocks.lockUnlock.mockResolvedValueOnce({ unlock_token: 'late' });
    const pending = [
      taxonomy.refreshFolders(),
      taxonomy.refreshTaxonomy(),
      taxonomy.refreshGlobalFilter(),
      taxonomy.refreshLocks(true),
      taxonomy.unlock('folder', 'private', 'password'),
    ];
    taxonomy.clearSession();
    const empty = { lockDialog: null, unlockTarget: null, folders: null, categories: [], tagList: [], allCount: 0 };
    expect(taxonomy).toMatchObject(empty);
    expect(hasUnlockTicket()).toBe(false);
    await Promise.all(pending);
    expect(hasUnlockTicket()).toBe(false);
    expect(taxonomy).toMatchObject(empty);
    expect(taxonomy.isHidden('folder', 'old')).toBe(false);
    expect(mocks.itemSkeleton).not.toHaveBeenCalled();
    expect(library.toast).toBeNull();
  });

  it('旧库仍在读目录时新库可独立刷新，旧库排队的刷新不会追到新库', async () => {
    const taxonomy = useTaxonomyStore();
    const old = deferred<typeof folder>();
    mocks.folderList.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...folder, name: '新库' });
    taxonomy.refreshFoldersSoon();
    await vi.advanceTimersByTimeAsync(300);
    taxonomy.refreshFoldersSoon();
    taxonomy.refreshTaxonomySoon();
    taxonomy.clearSession();
    taxonomy.refreshFoldersSoon();
    await vi.advanceTimersByTimeAsync(300);
    expect(taxonomy.folders?.name).toBe('新库');
    old.resolve(folder);
    await vi.advanceTimersByTimeAsync(1000);
    expect(taxonomy.folders?.name).toBe('新库');
    expect(mocks.folderList).toHaveBeenCalledTimes(2);
    expect(mocks.libraryCounts).not.toHaveBeenCalled();
  });

  it('旧库删除回执不改变新库同名标签的视图', async () => {
    const taxonomy = useTaxonomyStore();
    const library = useLibraryStore();
    mocks.tagDelete.mockResolvedValueOnce(undefined);
    const old = taxonomy.tagDelete('海报');
    taxonomy.clearSession();
    library.view = { kind: 'tag', name: '海报' };
    await old;
    expect(library.view).toEqual({ kind: 'tag', name: '海报' });
    expect(mocks.libraryCounts).not.toHaveBeenCalled();
    expect(mocks.itemSkeleton).not.toHaveBeenCalled();
  });

  it('释放分类 store 时取消计时并解绑后续目录事件', async () => {
    const library = useLibraryStore();
    const taxonomy = useTaxonomyStore();
    taxonomy.refreshFoldersSoon();
    taxonomy.refreshTaxonomySoon();
    taxonomy.$dispose();
    library.events.onFolderChanged('external');
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.folderList).not.toHaveBeenCalled();
    expect(mocks.libraryCounts).not.toHaveBeenCalled();
  });
});

describe('refreshTaxonomy', () => {
  it('持续导入时侧栏无需等到最后一批才能刷新', async () => {
    vi.useFakeTimers();
    try {
      const taxonomy = useTaxonomyStore();
      mocks.libraryCounts.mockResolvedValueOnce(counts(9));
      for (let i = 0; i < 5; i++) {
        taxonomy.refreshTaxonomySoon();
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(mocks.libraryCounts).toHaveBeenCalledTimes(1);
      expect(taxonomy.allCount).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('旧请求晚到时不覆盖后发出的计数', async () => {
    const firstRoot = deferred<number>();
    const secondRoot = deferred<number>();
    mocks.libraryCounts.mockReturnValueOnce(firstRoot.promise.then(counts)).mockReturnValueOnce(secondRoot.promise.then(counts));

    const taxonomy = useTaxonomyStore();
    const first = taxonomy.refreshTaxonomy();
    const second = taxonomy.refreshTaxonomy();

    secondRoot.resolve(7);
    await second;
    expect(taxonomy.rootCount).toBe(7);

    firstRoot.resolve(99);
    await first;
    expect(taxonomy.rootCount).toBe(7);
    expect(taxonomy.allCount).toBe(8);
    expect(taxonomy.trashTotal).toBe(3);
    expect(taxonomy.uncategorizedCount).toBe(2);
    expect(taxonomy.untaggedCount).toBe(1);
    expect(mocks.libraryCounts).toHaveBeenCalledTimes(2);
  });
});
