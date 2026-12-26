import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { hasShell, shell } from '@/shared/lib/platform';
import { errorText } from '@/shared/lib/storeUtil';
import type { GlobalFilter, ItemListRequest, QueryState, ViewPrefs, ViewState, VisualQuery } from '@/shared/types';
import { EMPTY_FILTERS, filterCount, filterParams, sameQuery } from './logic/filters';
import { isGlobalViewKind, sameNameSet } from './logic/viewLogic';
import { createViewNavigation, type ViewNavigationDeps, type ViewValidators } from './navigation';

type QueryDeps = Pick<ViewNavigationDeps, 'library' | 'editLocked' | 'showToast'> & { resetList: () => Promise<void> };

function defaultQuery(): QueryState {
  return { keywords: [], orderBy: 'modification_time', order: 'desc' };
}

export function createLibraryQuery({ library, editLocked, showToast, resetList }: QueryDeps) {
  const view = ref<ViewState>({ kind: 'all' });
  const query = ref(defaultQuery());
  const filtersPinned = ref(false);
  const activeFilterCount = computed(() => filterCount(query.value));
  /** 视图排序偏好（folder/category/tag 作用域；folder 继承沿父链解析） */
  const viewPrefs = ref<ViewPrefs>({});
  /** 侧栏和列表查询共用一份隐藏集。 */
  const globalFilter = ref<GlobalFilter>({ folders: [], categories: [], tags: [] });
  const isTrash = computed(() => view.value.kind === 'trash');
  const currentFolderPath = computed(() => (view.value.kind === 'folder' ? view.value.path : null));
  /** 当前视图名称（检查器「分区状态」标题） */
  const viewTitle = computed(() => {
    const v = view.value;
    if (v.kind === 'all') return '全部素材';
    if (v.kind === 'root') return '根目录';
    if (v.kind === 'uncategorized') return '未分类';
    if (v.kind === 'untagged') return '无标签';
    if (v.kind === 'trash') return '回收站';
    if (v.kind === 'tag' || v.kind === 'category') return v.name;
    return v.path.split('/').pop() ?? '';
  });

  const nav = createViewNavigation({
    view,
    query,
    viewPrefs,
    editLocked,
    library,
    filtersPinned,
    resetList: () => void resetList(),
    showToast,
  });
  const { restoreView, applySortForView, setView, correctView, goBack, goForward, canGoBack, canGoForward, persistSortForCurrentView, resetSort } = nav;

  /** 顶栏搜索草稿，提交后写入 keywords */
  const searchText = ref('');
  const ranked = shallowRef<{ source: string; label: string; ids: string[] } | null>(null);
  const rankingBusy = ref(false);
  let rankingVersion = 0;
  function cancelRankedSearch() {
    rankingVersion++;
    rankingBusy.value = false;
    ranked.value = null;
  }
  onScopeDispose(cancelRankedSearch);
  watch(
    view,
    () => {
      if (ranked.value) searchText.value = '';
      cancelRankedSearch();
    },
    { flush: 'sync' },
  );
  async function searchRanked(input: VisualQuery | { plugin: string; command: string; input: string }, label: string) {
    if (!hasShell || isTrash.value) return;
    const version = ++rankingVersion;
    rankingBusy.value = true;
    try {
      const ids = 'plugin' in input ? await shell.runPlugin({ ...input, view: viewScope() }) : await shell.aiSearch(input, viewScope());
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) throw new Error('搜索结果无效');
      if (version !== rankingVersion) return;
      ranked.value = { source: 'plugin' in input ? input.plugin : 'ai', label, ids };
      searchText.value = label;
      query.value.keywords = [];
      await resetList();
    } catch (e) {
      if (version === rankingVersion) showToast(errorText(e));
    } finally {
      if (version === rankingVersion) rankingBusy.value = false;
    }
  }

  function setQuery(patch: Partial<QueryState>) {
    const next = { ...query.value, ...patch };
    if (sameQuery(query.value, next)) return;
    const sortChanged = next.orderBy !== query.value.orderBy || next.order !== query.value.order;
    query.value = next;
    if (sortChanged) persistSortForCurrentView();
    void resetList();
  }

  function resetFilters() {
    filtersPinned.value = false;
    setQuery(EMPTY_FILTERS);
  }

  /** 搜索框回车提交：按空格拆关键词 */
  function submitSearch() {
    const wasRanked = !!ranked.value;
    cancelRankedSearch();
    const keywords = searchText.value.trim().split(/\s+/).filter(Boolean);
    searchText.value = keywords.join(' ');
    if (!wasRanked && searchText.value === query.value.keywords.join(' ')) return;
    query.value.keywords = keywords;
    void resetList();
  }

  /** 骨架与视口共用筛选范围，视口补详情时再用 ids 限定候选。 */
  function listParams(): Omit<ItemListRequest, 'offset' | 'limit'> {
    return {
      keywords: query.value.keywords.length > 0 ? query.value.keywords : undefined,
      ...filterParams(query.value),
      ids: ranked.value?.ids,
      order_by: ranked.value ? 'ids' : query.value.orderBy,
      order: query.value.order,
      in_trash: isTrash.value || undefined,
      ...globalExcludes(),
      ...viewScope(),
    };
  }

  // 先在当前视图内比较向量，避免小文件夹被全库前 200 条结果挤掉。
  function viewScope() {
    return {
      folders: view.value.kind === 'folder' ? [view.value.path] : view.value.kind === 'root' ? [''] : undefined,
      folders_exact: view.value.kind === 'root' ? true : undefined,
      without_categories: view.value.kind === 'uncategorized' ? true : undefined,
      without_tags: view.value.kind === 'untagged' ? true : undefined,
      categories: view.value.kind === 'category' ? [view.value.name] : undefined,
      tags: view.value.kind === 'tag' ? [view.value.name] : undefined,
    };
  }

  /** “不在全局列表显示”只影响浏览。按已提交的查询判定，输入草稿不会提前解除隐藏。 */
  const usesGlobalFilter = computed(() => isGlobalViewKind(view.value) && !query.value.keywords.length && !ranked.value);
  function exclusionActive(): boolean {
    if (!usesGlobalFilter.value) return false;
    const gf = globalFilter.value;
    return gf.folders.length + gf.categories.length + gf.tags.length > 0;
  }

  /** 隐藏排除参数：仅全局类视图且隐藏集非空时附带（OR 语义：命中任一隐藏维度即排除） */
  function globalExcludes(): Pick<ItemListRequest, 'exclude_folders' | 'exclude_categories' | 'exclude_tags'> {
    if (!exclusionActive()) {
      return {};
    }
    const gf = globalFilter.value;
    return {
      exclude_folders: gf.folders.length > 0 ? gf.folders : undefined,
      exclude_categories: gf.categories.length > 0 ? gf.categories : undefined,
      exclude_tags: gf.tags.length > 0 ? gf.tags : undefined,
    };
  }

  /** 写入后的主动回读与 SSE 可能先后返回同一份快照。 */
  function setGlobalFilter(gf: GlobalFilter): boolean {
    const current = globalFilter.value;
    if (sameNameSet(current.folders, gf.folders) && sameNameSet(current.categories, gf.categories) && sameNameSet(current.tags, gf.tags)) return false;
    globalFilter.value = gf;
    return true;
  }

  function clearQuery() {
    query.value = defaultQuery();
    filtersPinned.value = false;
    searchText.value = '';
    viewPrefs.value = {};
    view.value = { kind: 'all' };
    nav.resetHistory();
  }

  function restoreQuery(validators: ViewValidators, prefs: ViewPrefs) {
    viewPrefs.value = prefs;
    restoreView(validators);
    applySortForView(view.value);
    nav.resetHistory();
  }

  return {
    clearQuery,
    restoreQuery,
    listParams,
    exclusionActive,
    bindings: {
      view,
      query,
      viewTitle,
      isTrash,
      currentFolderPath,
      viewPrefs,
      searchText,
      ranked,
      rankingBusy,
      searchRanked,
      cancelRankedSearch,
      submitSearch,
      globalFilter,
      usesGlobalFilter,
      setGlobalFilter,
      filtersPinned,
      activeFilterCount,
      resetFilters,
      setQuery,
      resetHistory: nav.resetHistory,
      setView,
      correctView,
      goBack,
      goForward,
      canGoBack,
      canGoForward,
      resetSort,
    },
  };
}

export type LibraryQuery = ReturnType<typeof createLibraryQuery>;
