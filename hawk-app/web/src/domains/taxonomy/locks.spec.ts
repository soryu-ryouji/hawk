// @vitest-environment jsdom
// 锁判定的纯逻辑与流程测试：coveringLock 的祖先链解析（锁条目可以是祖先文件夹）、
// isLocked/isUnlocked 的组合语义（票据持有即解锁）、进入锁定视图的 403 → lockedView
// 锁占位流程与解锁退场。api 层 mock。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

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
  lockList: vi.fn(() => Promise.resolve({ folders: ['private'], categories: [] as string[], tags: [] as string[], unlocked: false })),
  folderList: vi.fn(() => Promise.resolve({ path: '', name: '', children: [], count: 0, modification_time: 0 })),
  categoryList: vi.fn(async () => []),
  tagList: vi.fn(async () => []),
  libraryCounts: vi.fn(async () => ({ all: 0, root: 0, trash: 0, uncategorized: 0, untagged: 0 })),
  globalFilterSet: vi.fn(async () => {}),
  globalFilterList: vi.fn(async () => ({ folders: [] as string[], categories: [] as string[], tags: [] as string[] })),
  viewPreferences: vi.fn(async () => ({})),
  lockUnlock: vi.fn(() => Promise.resolve({ unlock_token: 't-test' })),
  itemSkeleton: vi.fn(() => Promise.resolve({ items: [], total_size: 0 })),
  appStatus: vi.fn(),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: mocks }));
vi.mock('@/shared/lib/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/lib/platform')>();
  return { ...actual, hasShell: false };
});

import { useTaxonomyStore } from '@/domains/taxonomy';
import { useLibraryStore } from '@/domains/library';
import { clearUnlockTicket, setUnlockTicket } from '@/shared/api/client';
import { ApiError } from '@/shared/api/client';

describe('taxonomy 锁判定', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    clearUnlockTicket(); // 票据是模块级状态，跨用例隔离
  });

  it('隐藏集写入和事件共用快照，重复事件和具体目录不重查列表', async () => {
    const taxonomy = useTaxonomyStore();
    const library = useLibraryStore();
    const hidden = { folders: ['A', 'B'], categories: [], tags: [] };
    mocks.globalFilterList.mockResolvedValueOnce(hidden);
    await taxonomy.setHidden('folder', 'A', true);
    library.events.onGlobalFilterChanged({ ...hidden, folders: ['B', 'A'] });
    await Promise.resolve();
    expect(mocks.itemSkeleton).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ exclude_folders: ['A', 'B'] }), expect.any(AbortSignal));
    library.setView({ kind: 'folder', path: 'B' });
    mocks.itemSkeleton.mockClear();
    library.events.onGlobalFilterChanged({ ...hidden, folders: [] });
    expect(taxonomy.isHidden('folder', 'B')).toBe(false);
    expect(mocks.itemSkeleton).not.toHaveBeenCalled();
  });

  it('coveringLock：文件夹取自身或最近锁定祖先；分类/标签精确匹配', () => {
    const taxonomy = useTaxonomyStore();
    taxonomy.locks.folders = ['posters'];
    taxonomy.locks.categories = ['私密'];
    taxonomy.locks.tags = ['nsfw'];

    // 文件夹：自身命中
    expect(taxonomy.coveringLock('folder', 'posters')).toBe('posters');
    // 子孙路径取最近锁定祖先
    expect(taxonomy.coveringLock('folder', 'posters/2024')).toBe('posters');
    // 无锁路径；前缀字符串相似但非路径祖先
    expect(taxonomy.coveringLock('folder', 'other')).toBeNull();
    expect(taxonomy.coveringLock('folder', 'po')).toBeNull();

    // 分类/标签：精确匹配
    expect(taxonomy.coveringLock('category', '私密')).toBe('私密');
    expect(taxonomy.coveringLock('category', '其他')).toBeNull();
    expect(taxonomy.coveringLock('tag', 'nsfw')).toBe('nsfw');
  });

  it('isLocked / isUnlocked：全局票据解锁所有维度，无锁路径不算已解锁', () => {
    const taxonomy = useTaxonomyStore();
    taxonomy.locks = { folders: ['private', 'other'], categories: ['secret'], tags: [] };

    // 覆盖但未解锁
    expect(taxonomy.isLocked('folder', 'private/photos')).toBe(true);
    expect(taxonomy.isUnlocked('folder', 'private/photos')).toBe(false);

    setUnlockTicket('t1');
    expect(taxonomy.isUnlocked('folder', 'private/photos')).toBe(true);
    expect(taxonomy.isUnlocked('folder', 'other')).toBe(true);
    expect(taxonomy.isUnlocked('category', 'secret')).toBe(true);

    // 未锁路径：isLocked false，isUnlocked false（无锁可解）
    expect(taxonomy.isLocked('folder', 'public')).toBe(false);
    expect(taxonomy.isUnlocked('folder', 'public')).toBe(false);

    clearUnlockTicket();
    expect(taxonomy.isUnlocked('folder', 'other')).toBe(false);
    expect(taxonomy.isUnlocked('category', 'secret')).toBe(false);
  });

  it('进入已知锁入口时同步显示解锁页，后台刷新也无需发起注定拒绝的请求', async () => {
    const library = useLibraryStore();
    const taxonomy = useTaxonomyStore();
    taxonomy.locks.folders = ['private'];
    library.setView({ kind: 'folder', path: 'private' });
    expect(library.lockedView).toEqual({ dimension: 'folder', name: 'private' });
    expect(library.loading).toBe(false);
    await library.reloadSkeleton();
    expect(mocks.itemSkeleton).not.toHaveBeenCalled();
  });

  it('服务端先收紧访问范围，查询 403 时重新取锁并回到最外层入口', async () => {
    const library = useLibraryStore();
    useTaxonomyStore();
    mocks.itemSkeleton.mockRejectedValueOnce(new ApiError('LOCKED', '已锁定', 403));
    library.setView({ kind: 'folder', path: 'private/photos' });
    await vi.waitFor(() => expect(library.lockedView).toEqual({ dimension: 'folder', name: 'private' }));
    expect(library.view).toEqual({ kind: 'folder', path: 'private' });
    expect(library.skeleton).toEqual([]);
  });

  it('断线期间密码变更导致票据失效，即使入口未改名也须收回可见内容', async () => {
    const library = useLibraryStore();
    const taxonomy = useTaxonomyStore();
    taxonomy.locks.folders = ['private'];
    setUnlockTicket('still-valid');
    mocks.lockList.mockResolvedValueOnce({ folders: ['private'], categories: [], tags: [], unlocked: true });
    await taxonomy.refreshLocks(true);
    expect(taxonomy.isUnlocked('folder', 'private')).toBe(true);
    library.searchText = 'private title';
    library.query.keywords = ['private'];
    taxonomy.lockDialog = { mode: 'set', dimension: 'folder', name: 'private/photos' };
    taxonomy.globalFilter.folders = ['private/photos', 'public'];
    library.viewPrefs['folder:private/photos'] = { order_by: 'name', order: 'asc' };
    await taxonomy.refreshLocks(true);
    expect(taxonomy.isUnlocked('folder', 'private')).toBe(false);
    expect(taxonomy.lockDialog).toBeNull();
    expect(library.searchText).toBe('');
    expect(library.query.keywords).toEqual([]);
    expect(library.viewPrefs).toEqual({});
    expect(taxonomy.globalFilter.folders).not.toContain('private/photos');
  });

  it('重新锁定时旧文件夹树与计数立即消失，延迟返回的旧树失效', async () => {
    const taxonomy = useTaxonomyStore();
    const oldTree = { path: '', name: '', children: [], count: 99, modification_time: 1 };
    let finish!: (value: typeof oldTree) => void;
    setUnlockTicket('valid');
    taxonomy.folders = oldTree;
    taxonomy.allCount = 99;
    mocks.folderList.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = taxonomy.refreshFolders();
    taxonomy.relockAll();
    expect(taxonomy.folders).toBeNull();
    expect(taxonomy.allCount).toBe(0);
    finish(oldTree);
    await pending;
    expect(taxonomy.folders?.count).toBe(0);
  });

  it('解锁成功：lockedView 退场并原地重查当前视图', async () => {
    const library = useLibraryStore();
    const taxonomy = useTaxonomyStore();
    taxonomy.locks.folders = ['private'];
    library.setLockedView({ dimension: 'folder', name: 'private' });

    mocks.lockList.mockResolvedValueOnce({ folders: ['private'], categories: [], tags: [], unlocked: true });
    const ok = await taxonomy.unlock('folder', 'private', 'pw');
    expect(ok).toBe(true);
    // 解锁后锁占位立即退场；票据已登记
    expect(library.lockedView).toBeNull();
    expect(taxonomy.isUnlocked('folder', 'private/x')).toBe(true);
  });

  it('重新锁定立即清除进度中的资源名', () => {
    const library = useLibraryStore();
    const taxonomy = useTaxonomyStore();
    library.events.onTaskProgress({
      task: 'thumbnail',
      pending: 0,
      active: 1,
      active_resources: [{ id: 'a', name: 'secret.png', path: 'private/secret.png' }],
    });
    setUnlockTicket('t1');

    taxonomy.relock();

    expect(library.taskBacklog).toEqual({ pending: 0, active: 1, activeResources: [] });
  });

  it('重新锁定使在途的旧解锁状态响应失效', async () => {
    const library = useLibraryStore();
    const taxonomy = useTaxonomyStore();
    setUnlockTicket('t1');
    library.events.onTaskProgress({
      task: 'thumbnail',
      pending: 0,
      active: 1,
      active_resources: [{ id: 'a', name: 'secret.png', path: 'private/secret.png' }],
    });
    const status = {
      index: { pending: 0, active: 0 },
      thumbnail: { pending: 0, active: 1, active_resources: [{ id: 'a', name: 'secret.png', path: 'private/secret.png' }] },
    };
    let resolveStatus!: (value: typeof status) => void;
    mocks.appStatus.mockReturnValueOnce(
      new Promise<typeof status>((resolve) => {
        resolveStatus = resolve;
      }),
    );
    const syncing = library.syncTaskStatus();

    taxonomy.relock();
    resolveStatus(status);
    await syncing;

    expect(library.taskBacklog?.activeResources).toEqual([]);
  });
});
