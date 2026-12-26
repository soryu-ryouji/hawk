// 分类维度 store：文件夹树 / 分类 / 标签 / 侧栏计数，及其 CRUD 与 SSE 刷新。
// 引用方向（DAG）：本 store 可读主 store（view/correctView/showToast）；主 store 不得反向引用——
// init/SSE 的跨 store 编排由组件层（App.vue）负责，restoreView 的校验经 validators 参数注入。
import { computed, ref } from 'vue';
import { useDebounceFn } from '@vueuse/core';
import { defineStore } from 'pinia';
import { api } from '@/shared/api/endpoints';
import { clearUnlockTicket, hasUnlockTicket, setUnlockTicket, unlockGeneration } from '@/shared/api/client';
import { errorText } from '@/shared/lib/storeUtil';
import { registerTaxonomyHooks, useLibraryStore } from '@/domains/library';
import { useQuickAccessStore } from './quickAccess';
import type { CategoryInfo, FolderNode, GlobalFilter, Locks, TagInfo } from '@/shared/types';

export const useTaxonomyStore = defineStore('taxonomy', () => {
  const library = useLibraryStore();
  const quick = useQuickAccessStore();

  // ---- state ----
  const folders = ref<FolderNode | null>(null);
  const categories = ref<CategoryInfo[]>([]);
  const tagList = ref<TagInfo[]>([]);
  const trashTotal = ref(0);
  /** 全部素材计数（应用隐藏排除后；不再用文件夹树根节点计数——那是未过滤口径） */
  const allCount = ref(0);
  // 侧栏智能条目计数（limit:1 只取 total）
  const rootCount = ref(0);
  const uncategorizedCount = ref(0);
  const untaggedCount = ref(0);
  /** 全局列表隐藏集（与主 store 共用同一份：变更经 applyGlobalFilter 同步两侧） */
  const globalFilter = ref<GlobalFilter>({ folders: [], categories: [], tags: [] });

  // ---- 隐藏集 ----
  const hiddenFolderSet = computed(() => new Set(globalFilter.value.folders));
  const hiddenCategorySet = computed(() => new Set(globalFilter.value.categories));
  const hiddenTagSet = computed(() => new Set(globalFilter.value.tags));

  /** 维度是否被标记为全局列表隐藏（文件夹为精确路径命中；子树继承由查询层前缀匹配承担） */
  function isHidden(kind: 'folder' | 'category' | 'tag', name: string): boolean {
    const set = kind === 'folder' ? hiddenFolderSet.value : kind === 'category' ? hiddenCategorySet.value : hiddenTagSet.value;
    return set.has(name);
  }

  /** 隐藏集落位：本 store 与主 store 同步同一份（纯状态，无后续动作；首屏加载不应触发重查） */
  function applyGlobalFilter(gf: GlobalFilter) {
    globalFilter.value = gf;
    library.setGlobalFilter(gf);
  }

  /** 隐藏集变更的联动收尾：成员与计数均已变化 → 重查骨架 + 防抖刷新计数 */
  function onGlobalFilterUpdated(gf: GlobalFilter) {
    applyGlobalFilter(gf);
    refreshTaxonomySoon();
    void library.reloadSkeleton();
  }

  async function refreshGlobalFilter() {
    const generation = unlockGeneration;
    try {
      const filter = await api.globalFilterList();
      if (generation === unlockGeneration) applyGlobalFilter(filter);
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  /** 标记/取消隐藏（右键菜单与设置面板共用）：本地先行对齐（SSE 回声到达后幂等重放） */
  async function setHidden(kind: 'folder' | 'category' | 'tag', name: string, hidden: boolean) {
    try {
      await api.globalFilterSet(kind, name, hidden);
      await refreshGlobalFilter();
      onGlobalFilterUpdated(globalFilter.value);
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  // ---- 锁（.hawk/locks.toml，服务端强制；解锁票据由 client 层独立持有） ----
  const locks = ref<Locks>({ folders: [], categories: [], tags: [] });
  const lockFolderSet = computed(() => new Set(locks.value.folders));
  const lockCategorySet = computed(() => new Set(locks.value.categories));
  const lockTagSet = computed(() => new Set(locks.value.tags));

  /** 顶栏可在任意视图解锁全库（包括仅回收站里有锁时），服务端接受任一有效锁入口。 */
  const unlockTarget = computed(() => {
    const { folders, categories, tags } = locks.value;
    if (folders.length) return { dimension: 'folder' as const, name: folders[0] };
    if (categories.length) return { dimension: 'category' as const, name: categories[0] };
    if (tags.length) return { dimension: 'tag' as const, name: tags[0] };
    return null;
  });
  const lockDialog = ref<{ mode: 'set' | 'change' | 'remove' | 'unlock'; dimension: 'folder' | 'category' | 'tag'; name: string } | null>(null);

  /** 上锁时只显示最外层入口，解锁后可直接管理嵌套的锁。 */
  function coveringLock(kind: 'folder' | 'category' | 'tag', name: string): string | null {
    if (kind === 'folder') {
      if (hasUnlockTicket() && lockFolderSet.value.has(name)) return name;
      for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) {
        const ancestor = name.slice(0, slash);
        if (lockFolderSet.value.has(ancestor)) return ancestor;
      }
      return lockFolderSet.value.has(name) ? name : null;
    }
    const set = kind === 'category' ? lockCategorySet.value : lockTagSet.value;
    return set.has(name) ? name : null;
  }

  /** 该维度是否被锁覆盖（树/面板锁图标与点击拦截用） */
  function isLocked(kind: 'folder' | 'category' | 'tag', name: string): boolean {
    return coveringLock(kind, name) !== null;
  }

  /** 本客户端是否已解锁该维度（全局票据解锁所有锁；无锁路径仍返回 false） */
  function isUnlocked(kind: 'folder' | 'category' | 'tag', name: string): boolean {
    const entry = coveringLock(kind, name);
    return entry !== null && hasUnlockTicket();
  }

  /** 权限收紧时不能用保留旧卡片的后台刷新。同步清空内容、作废旧请求，并通知界面撤掉浮层。 */
  const visibilityRevision = ref(0);
  function resetVisibility() {
    lockDialog.value = null;
    visibilityRevision.value++;
    library.clearTaskResources();
    library.cancelRankedSearch();
    library.searchText = '';
    library.query.keywords = [];
    const visible = (path: string) => {
      const entry = coveringLock('folder', path);
      return !entry || entry === path;
    };
    locks.value.folders = locks.value.folders.filter(visible);
    applyGlobalFilter({ ...globalFilter.value, folders: globalFilter.value.folders.filter(visible) });
    for (const scope of Object.keys(library.viewPrefs)) {
      if (scope.startsWith('folder:') && !visible(scope.slice(7))) delete library.viewPrefs[scope];
    }
    // 在第一次 await 前撤下旧的路径和计数，并使在途的解锁态请求失效。
    folders.value = null;
    categories.value = [];
    tagList.value = [];
    trashTotal.value = allCount.value = rootCount.value = uncategorizedCount.value = untaggedCount.value = 0;
    void refreshFolders();
    void refreshTaxonomy();
    const path = library.currentFolderPath;
    const entry = path && coveringLock('folder', path);
    if (entry && entry !== path) library.correctView({ kind: 'folder', path: entry });
    else void library.resetList();
    library.resetHistory();
  }

  function relockAll(): boolean {
    const hadTicket = clearUnlockTicket();
    const hadDialog = !!lockDialog.value;
    lockDialog.value = null;
    if (!hadTicket && !library.lockedView) return hadDialog;
    resetVisibility();
    return true;
  }

  function onLocksUpdated(next: Locks) {
    locks.value = next;
    // 事件只带锁名称，不能区分改密与其他变更，和原生端一样重新验证。
    clearUnlockTicket();
    resetVisibility();
    void refreshGlobalFilter();
  }

  async function refreshLocks(reconnect = false) {
    const generation = unlockGeneration;
    try {
      const { unlocked, ...next } = await api.lockList();
      if (generation !== unlockGeneration) return;
      if ((hasUnlockTicket() && !unlocked) || (reconnect && !unlocked && JSON.stringify(next) !== JSON.stringify(locks.value))) {
        onLocksUpdated(next);
      } else locks.value = next;
    } catch (e) {
      if (reconnect && generation === unlockGeneration) relockAll();
      library.showToast(errorText(e));
    }
  }

  /** 解锁（任何 token 可用）：登记票据 + 退锁占位界面 + 原地重查当前视图（导航早已发生，
   *  密码正确即从锁界面替换为实际内容） */
  async function unlock(kind: 'folder' | 'category' | 'tag', name: string, password: string, onError?: (message: string) => void): Promise<boolean> {
    const generation = unlockGeneration;
    try {
      const res = await api.lockUnlock(kind, name, password);
      if (generation !== unlockGeneration) return false;
      setUnlockTicket(res.unlock_token);
      const wasLocked = !!library.lockedView;
      library.setLockedView(null);
      void refreshFolders();
      void refreshTaxonomy();
      void refreshLocks();
      const active = unlockGeneration;
      if (wasLocked) void library.resetList();
      // 解锁后的全局浏览需先补齐之前被省略的隐藏子目录。
      void refreshGlobalFilter().then(() => {
        if (!wasLocked && active === unlockGeneration) void library.reloadSkeleton();
      });
      void refreshUnlockedPreferences();
      return true;
    } catch (e) {
      if (generation === unlockGeneration) (onError ?? library.showToast)(errorText(e));
      return false;
    }
  }

  async function refreshUnlockedPreferences() {
    const generation = unlockGeneration;
    try {
      const prefs = await api.viewPreferences();
      if (generation === unlockGeneration) library.viewPrefs = prefs;
    } catch {
      // 与启动时一致，读取偏好失败仍可继续浏览。
    }
  }

  /** 锁定回去：仅丢弃本客户端全局票据（不影响其他已解锁的客户端） */
  function relock() {
    if (clearUnlockTicket()) resetVisibility();
  }

  /** 设锁/改密（admin）：成功后刷新锁集（locks.changed 事件也会到达，幂等） */
  async function lockSet(
    kind: 'folder' | 'category' | 'tag',
    name: string,
    password: string,
    oldPassword?: string,
    onError?: (message: string) => void,
  ): Promise<boolean> {
    const revision = visibilityRevision.value;
    try {
      await api.lockSet(kind, name, password, oldPassword);
      if (revision === visibilityRevision.value) await refreshLocks();
      if (revision === visibilityRevision.value) onLocksUpdated(locks.value);
      return true;
    } catch (e) {
      (onError ?? library.showToast)(errorText(e));
      return false;
    }
  }

  /** 移除指定入口的锁，其他锁继续生效。 */
  async function lockRemove(kind: 'folder' | 'category' | 'tag', name: string, password: string, onError?: (message: string) => void): Promise<boolean> {
    const revision = visibilityRevision.value;
    try {
      await api.lockRemove(kind, name, password);
      if (revision === visibilityRevision.value) await refreshLocks();
      if (revision === visibilityRevision.value) onLocksUpdated(locks.value);
      return true;
    } catch (e) {
      (onError ?? library.showToast)(errorText(e));
      return false;
    }
  }

  // ---- getters ----
  /** 扁平化的文件夹树（移动到文件夹等选择控件用），含根目录 */
  const flatFolders = computed(() => {
    const list: { path: string; label: string }[] = [{ path: '', label: '（根目录）' }];
    const walk = (node: FolderNode, depth: number) => {
      for (const child of node.children) {
        list.push({ path: child.path, label: '　'.repeat(depth) + child.name });
        if (hasUnlockTicket() || !isLocked('folder', child.path)) walk(child, depth + 1);
      }
    };
    if (folders.value) {
      walk(folders.value, 0);
    }
    return list;
  });

  /** 扁平化的分类列表（添加到分类选择控件用） */
  const categoryOptions = computed(() => categories.value.map((c) => ({ name: c.name })));

  function folderExists(path: string): boolean {
    const walk = (node: FolderNode): boolean => node.path === path || node.children.some(walk);
    return folders.value ? walk(folders.value) : false;
  }

  function categoryExists(name: string): boolean {
    return categories.value.some((c) => c.name === name);
  }

  function tagExists(name: string): boolean {
    return tagList.value.some((t) => t.name === name);
  }

  // ---- 加载 ----

  /** 文件夹树请求版本：目录事件会立即刷新，慢的旧响应不得覆盖后发出的新树 */
  let folderRequestVersion = 0;

  async function refreshFolders() {
    const version = ++folderRequestVersion;
    try {
      const next = await api.folderList();
      if (version === folderRequestVersion) {
        folders.value = next;
      }
    } catch (e) {
      if (version === folderRequestVersion) {
        library.showToast(errorText(e));
      }
    }
  }

  /** 计数请求版本：并发刷新时旧响应不得覆盖后发出的新计数 */
  let taxonomyRequestVersion = 0;

  async function refreshTaxonomy() {
    const version = ++taxonomyRequestVersion;
    try {
      const [categoryList, tags, counts] = await Promise.all([api.categoryList(), api.tagList(), api.libraryCounts()]);
      if (version !== taxonomyRequestVersion) {
        return;
      }
      categories.value = categoryList;
      tagList.value = tags;
      trashTotal.value = counts.trash;
      allCount.value = counts.all;
      rootCount.value = counts.root;
      uncategorizedCount.value = counts.uncategorized;
      untaggedCount.value = counts.untagged;
    } catch (e) {
      if (version === taxonomyRequestVersion) {
        library.showToast(errorText(e));
      }
    }
  }

  // ---- 文件夹写操作 ----
  async function folderCreate(parentPath: string, name: string) {
    try {
      await api.folderCreate(name, parentPath || undefined);
      await refreshFolders();
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  async function folderRename(path: string, name: string) {
    try {
      const updated = await api.folderUpdate(path, { name });
      quick.rename('folder', path, updated.path);
      const current = library.currentFolderPath;
      if (current && (current === path || current.startsWith(path + '/'))) {
        library.correctView({ kind: 'folder', path: updated.path + current.slice(path.length) });
      }
      await refreshFolders();
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  async function folderDelete(path: string) {
    try {
      await api.folderDelete(path);
      quick.remove('folder', path);
      await refreshFolders();
      if (library.currentFolderPath === path || library.currentFolderPath?.startsWith(path + '/')) {
        library.correctView({ kind: 'all' });
      }
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  // ---- 分类/标签写操作 ----
  async function categoryCreate(name: string) {
    try {
      await api.categoryCreate(name);
      await refreshTaxonomy();
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  async function categoryRename(name: string, newName: string) {
    try {
      await api.categoryUpdate(name, newName);
      quick.rename('category', name, newName);
      await refreshTaxonomy();
      // 当前视图正在该分类下 → 跟随新名字（局部变量收窄判别联合）
      const v = library.view;
      if (v.kind === 'category' && v.name === name) {
        library.correctView({ kind: 'category', name: newName });
      }
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  async function categoryDelete(name: string) {
    try {
      await api.categoryDelete(name);
      quick.remove('category', name);
      await refreshTaxonomy();
      const v = library.view;
      if (v.kind === 'category' && v.name === name) {
        library.correctView({ kind: 'all' });
      }
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  async function tagCreate(name: string) {
    try {
      await api.tagCreate(name);
      await refreshTaxonomy();
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  async function tagRename(name: string, newName: string) {
    try {
      await api.tagUpdate(name, newName);
      quick.rename('tag', name, newName);
      await refreshTaxonomy();
      if (library.view.kind === 'tag' && library.view.name === name) {
        library.correctView({ kind: 'tag', name: newName });
      }
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  async function tagDelete(name: string) {
    try {
      await api.tagDelete(name);
      quick.remove('tag', name);
      await refreshTaxonomy();
      const v = library.view;
      if (v.kind === 'tag' && v.name === name) {
        library.correctView({ kind: 'all' });
      }
    } catch (e) {
      library.showToast(errorText(e));
    }
  }

  // ---- 刷新钩子（注册到主 store：SSE 事件与本地批量操作的分类维度刷新经此转发） ----
  const FOLDER_STRUCTURE_REFRESH_MS = 100;
  const FOLDER_COUNT_REFRESH_MS = 300;
  // 连续导入时与网格同步，至多等待一秒就更新侧栏。
  const debouncedRefreshTaxonomy = useDebounceFn(refreshTaxonomy, 300, { maxWait: 1000 });
  let folderRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let folderRefreshTimerDelay = FOLDER_COUNT_REFRESH_MS;
  let folderRefreshInFlight = false;
  let folderRefreshPending = false;
  let folderRefreshPendingDelay = FOLDER_COUNT_REFRESH_MS;

  /**
   * 文件夹树请求合并：窗口内只发一次；结构事件可把等待中的计数刷新提前。
   * in-flight 期间到达的事件合并为一次尾随刷新，避免并发重复拉取整棵树。
   */
  function queueFolderRefresh(delay: number) {
    if (folderRefreshInFlight) {
      folderRefreshPending = true;
      folderRefreshPendingDelay = Math.min(folderRefreshPendingDelay, delay);
      return;
    }
    if (folderRefreshTimer !== undefined) {
      if (delay >= folderRefreshTimerDelay) {
        return;
      }
      clearTimeout(folderRefreshTimer);
    }
    folderRefreshTimerDelay = delay;
    folderRefreshTimer = setTimeout(() => {
      folderRefreshTimer = undefined;
      void runFolderRefresh();
    }, delay);
  }

  async function runFolderRefresh() {
    folderRefreshInFlight = true;
    try {
      await refreshFolders();
    } finally {
      folderRefreshInFlight = false;
      if (folderRefreshPending) {
        folderRefreshPending = false;
        const delay = folderRefreshPendingDelay;
        folderRefreshPendingDelay = FOLDER_COUNT_REFRESH_MS;
        queueFolderRefresh(delay);
      }
    }
  }

  /** 防抖刷新入口（公共）：SSE hooks、服务层批量写操作、跨域调用统一走这些入口；
   *  refreshFolders 等裸函数仅供需等待结果的编排使用 */
  function refreshTaxonomySoon() {
    void debouncedRefreshTaxonomy();
  }

  function refreshFoldersSoon() {
    queueFolderRefresh(FOLDER_COUNT_REFRESH_MS);
  }

  registerTaxonomyHooks({
    refreshTaxonomy: refreshTaxonomySoon,
    refreshFolders: refreshFoldersSoon,
    refreshFoldersForStructure: () => queueFolderRefresh(FOLDER_STRUCTURE_REFRESH_MS),
    onGlobalFilterChanged: (filter) => onGlobalFilterUpdated(filter),
    onLocksChanged: (next) => onLocksUpdated(next),
    currentLock: () => {
      if (hasUnlockTicket()) return null;
      const v = library.view;
      if (v.kind === 'folder') {
        const entry = coveringLock('folder', v.path);
        if (entry) return { dimension: 'folder', name: entry };
      } else if ((v.kind === 'category' || v.kind === 'tag') && isLocked(v.kind, v.name)) {
        return { dimension: v.kind, name: v.name };
      }
      return null;
    },
    onLockedView: () => void refreshLocks(true),
  });

  return {
    folders,
    categories,
    tagList,
    trashTotal,
    allCount,
    rootCount,
    uncategorizedCount,
    untaggedCount,
    globalFilter,
    flatFolders,
    categoryOptions,
    folderExists,
    categoryExists,
    tagExists,
    isHidden,
    setHidden,
    locks,
    isLocked,
    isUnlocked,
    coveringLock,
    lockDialog,
    unlockTarget,
    visibilityRevision,
    unlock,
    relock,
    relockAll,
    lockSet,
    lockRemove,
    refreshLocks,
    refreshGlobalFilter,
    refreshFolders,
    refreshFoldersSoon,
    refreshTaxonomy,
    refreshTaxonomySoon,
    folderCreate,
    folderRename,
    folderDelete,
    categoryCreate,
    categoryRename,
    categoryDelete,
    tagCreate,
    tagRename,
    tagDelete,
  };
});
