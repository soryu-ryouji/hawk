// Pinia 主 store：视图/查询/列表/选择集/回收站与 SSE 事件编排（applyEvent）。
// 组件不直接调 api，读经本 store，写经 ./actions（服务层）；跨域经 index.ts 出口。
// SSE 事件经 applyEvent 分发（分类维度分支转发 taxonomy hooks，组件层编排）。
import { computed, ref, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import { useDebounceFn, useMediaQuery } from '@vueuse/core';
import type { components } from '@/shared/api/schema';
import { api, type AppInfo } from '@/shared/api/endpoints';
import { createViewNavigation, type ViewValidators } from './navigation';
import {
  displayPath,
  isGlobalViewKind,
  isUnfilteredView,
  indexSkeletonById,
  itemKey,
  locationSetChangedOf,
  mergeDetailOnUpdate,
  nextSelection,
  patchSkeletonOnUpdate,
  selectionUniqueIds,
  shouldReloadOnUpdate,
  splitKey,
  taxonomyChanged,
} from './logic/viewLogic';
import { hasShell, shell } from '@/shared/lib/platform';
import type { VisualQuery } from '@/shared/types';
import { loadText, saveText, STORAGE_KEYS } from '@/shared/lib/persist';
import { debounce, errorText } from '@/shared/lib/storeUtil';
import { ApiError } from '@/shared/api/client';
import type { GlobalFilter, Item, ItemListRequest, LibraryInfo, Locks, QueryState, SkeletonItem, ViewPrefs, ViewState } from '@/shared/types';

export const THUMB_SIZE_MIN = 120;
export const THUMB_SIZE_MAX = 280;
export const THUMB_SIZE_STEP = 8;

/** 分类维度刷新钩子：taxonomy store 创建时注册（子 → 主方向 import，主 store 不反向引用 taxonomy）。
 *  分类与文件级事件刷新内部防抖；目录结构事件单独走立即刷新入口。 */
export interface TaxonomyHooks {
  /** 分类/标签集合或成员计数可能变化 → 防抖刷新计数与词表 */
  refreshTaxonomy(): void;
  /** 文件级增删改变目录计数 → 防抖刷新文件夹树 */
  refreshFolders(): void;
  /** 目录结构事件（folder.changed）→ 以结构事件优先级合并刷新文件夹树 */
  refreshFoldersForStructure(): void;
  /** 全局列表隐藏集变更（SSE 负载为完整快照）→ 更新隐藏集并重查列表 */
  onGlobalFilterChanged(filter: GlobalFilter): void;
  /** 锁集变更（SSE 负载为名称快照）→ 更新锁集并重查列表 */
  onLocksChanged(locks: Locks): void;
  /** 已知为锁定视图时直接显示解锁表单，无需等服务端拒绝一次查询。 */
  currentLock(): { dimension: 'folder' | 'category' | 'tag'; name: string } | null;
  /** 未预期的 403 LOCKED，需要重新校验权限。 */
  onLockedView(): void;
}
let taxonomyHooks: TaxonomyHooks | null = null;
export function registerTaxonomyHooks(hooks: TaxonomyHooks): void {
  taxonomyHooks = hooks;
}

export type { ViewValidators } from './navigation';

export const useLibraryStore = defineStore('library', () => {
  // ---- state ----
  const view = ref<ViewState>({ kind: 'all' });
  const query = ref<QueryState>({ keywords: [], orderBy: 'modification_time', order: 'desc' });
  /** 当前视图全量骨架（id/path/width/height/star，与 item/list 同查询同排序）：布局与滚动条总高的唯一依据。
   *  同内容（同 hash）多位置各自成条，条目唯一标识为 itemKey(id, path)，selection/details 均以它为键 */
  const skeleton = shallowRef<SkeletonItem[]>([]);
  /** 已拉取的详情（视口窗口 + 预取），按条目 key 索引；不在视口的行只留骨架占位不渲染 */
  const details = ref(new Map<string, Item>());
  /** 当前视图（含筛选）未分页的全量字节数合计，检查器「分区状态」用 */
  const totalSize = ref(0);
  /** 整表（骨架）加载中 */
  const loading = ref(false);
  /** 视口窗口补数据中 */
  const pendingDetails = new Map<string, Promise<void>>();
  const windowLoading = ref(false);
  /** 骨架版本：换视图/骨架重载时自增，过期窗口响应据此丢弃 */
  let skeletonVersion = 0;
  /** 收到不含详情的失效事件后，在下一次成功骨架重载时清除对应详情缓存。 */
  const invalidatedDetailIds = new Set<string>();
  const selection = shallowRef<string[]>([]);
  // Shift 连选时起点固定，焦点跟随最后一次操作，即使向前选中或详情尚未加载。
  let rangeAnchor: string | undefined;
  const rangeEnd = ref<string>();
  const activeKey = computed(() => (rangeEnd.value && selectionSet.value.has(rangeEnd.value) ? rangeEnd.value : selection.value.at(-1)));
  /** 选中集的 O(1) 成员查询（渲染层一律用 has，不直接扫数组：
   *  全选数万条目时，逐卡片 includes 是 O(选中数×可见卡片数)，
   *  且响应式会跟踪数组的每个索引——每个卡片的渲染 effect 订阅上万个依赖） */
  const selectionSet = computed(() => new Set(selection.value));
  /** 多选评分和大小共用索引，改变选区时只遍历选中项。 */
  const skeletonByKey = computed(() => new Map(skeleton.value.map((s) => [itemKey(s.id, s.path), s])));
  /** 骨架按内容 id 的索引（item.updated 事件处理 O(1) 定位；随骨架替换重建） */
  const skeletonIndexMap = computed(() => indexSkeletonById(skeleton.value));

  function indexOfKey(key: string | undefined) {
    if (!key) return -1;
    const { id, path } = splitKey(key);
    return skeletonIndexMap.value.get(id)?.find((i) => skeleton.value[i].path === path) ?? -1;
  }

  /** 选择集的共有特性（标签/分类交集）：多选面板数据源。
   *  详情缓存只覆盖视口窗口，交集由服务端 item/aggregate 全量计算；选择集 ≤1 时为 null */
  const selectionAggregate = ref<{ tags: string[]; categories: string[] } | null>(null);
  let aggregateVersion = 0;
  const debouncedAggregateFetch = debounce(200);

  watch(selection, invalidateAggregate);

  function invalidateAggregate() {
    aggregateVersion++;
    selectionAggregate.value = null;
    if (selection.value.length > 1) {
      debouncedAggregateFetch(() => {
        if (selection.value.length > 1) void fetchSelectionAggregate();
      });
    }
  }

  /** 拉取选择集聚合（版本守卫丢弃过期响应） */
  async function fetchSelectionAggregate() {
    const version = ++aggregateVersion;
    const ids = selectionUniqueIds(selection.value);
    try {
      const res = await api.itemAggregate(ids);
      if (version === aggregateVersion) {
        selectionAggregate.value = { tags: res.common_tags, categories: res.common_categories };
      }
    } catch {
      // 下次选择变更/批量操作完成时再对齐
    }
  }
  const library = ref<LibraryInfo | null>(null);
  // 顶栏与设置共用尺寸偏好。首次使用时小屏浏览器默认为单列大图流，手动调节后固定。
  const userThumbSize = ref(loadUserThumbSize());
  const squareGrid = ref(loadText(STORAGE_KEYS.squareGrid) === '1');
  watch(squareGrid, (enabled) => saveText(STORAGE_KEYS.squareGrid, enabled ? '1' : '0'));
  const wideEnough = useMediaQuery('(min-width: 700px)');
  const thumbSize = computed(() => userThumbSize.value ?? (hasShell || wideEnough.value ? 160 : THUMB_SIZE_MAX));

  function loadUserThumbSize(): number | null {
    const saved = Number(loadText(STORAGE_KEYS.thumbSize));
    return Number.isFinite(saved) && saved >= THUMB_SIZE_MIN && saved <= THUMB_SIZE_MAX ? saved : null;
  }

  /** 用户显式设置缩略图尺寸（设置面板滑杆/± 按钮）：写入偏好并停止跟随动态默认 */
  function setUserThumbSize(size: number) {
    userThumbSize.value = Math.min(THUMB_SIZE_MAX, Math.max(THUMB_SIZE_MIN, size));
    saveText(STORAGE_KEYS.thumbSize, String(userThumbSize.value));
  }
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
  const toast = ref<string | null>(null);
  /** 缩略图后台积压（task.progress 事件驱动；null 表示无积压，右下角卡片隐藏） */
  const taskBacklog = ref<{ pending: number; active: number; activeResources: { id: string; name: string; path: string }[] } | null>(null);
  let thumbnailProgressVersion = 0;
  let indexProgressVersion = 0;
  const indexProgress = ref<components['schemas']['IndexBacklog'] | null>(null);
  const sidebarVisible = ref(true);
  const inspectorVisible = ref(loadText(STORAGE_KEYS.inspectorHidden) !== '1');
  watch(inspectorVisible, (visible) => saveText(STORAGE_KEYS.inspectorHidden, visible ? '0' : '1'));
  /** 筛选工具列手动展开（评分/颜色等条件激活时条带常驻，见 hasActiveFilters） */
  const filterBarVisible = ref(false);
  /** 视图排序偏好（folder/category/tag 作用域；folder 继承沿父链解析） */
  const viewPrefs = ref<ViewPrefs>({});
  /** 全局列表隐藏集（.hawk/global_filter.toml）：由 taxonomy store 拉取后经 setGlobalFilter 注入
   * （引用方向 DAG：主 store 不反向引用 taxonomy），listParams 在全局类视图附带排除参数 */
  const globalFilter = ref<GlobalFilter>({ folders: [], categories: [], tags: [] });
  /** 当前视图被锁（覆盖视图的锁条目；403 LOCKED 时由 taxonomy hook 解析写入）：
   *  非空时内容区显示锁占位界面（密码输入），查询成功或解锁后清位回到网格 */
  const lockedView = ref<{ dimension: 'folder' | 'category' | 'tag'; name: string } | null>(null);

  // ---- getters ----
  const isTrash = computed(() => view.value.kind === 'trash');
  /** 查询带筛选条件时筛选工具列常驻显示 */
  const hasActiveFilters = computed(() => query.value.star !== undefined || !!query.value.color || query.value.size !== undefined);
  const currentFolderPath = computed(() => (view.value.kind === 'folder' ? view.value.path : null));
  const primarySelected = computed(() => (activeKey.value ? (details.value.get(activeKey.value) ?? null) : null));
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
  /** 当前视图条目数（= 骨架长度；骨架未加载时为 0） */
  const total = computed(() => skeleton.value.length);
  /** 遍历阶段总数未知，哈希只处理新增或有变动的文件。 */
  const indexProgressText = computed(() => {
    const p = indexProgress.value;
    if (!p) return '';
    if (p.phase === 'hash' && p.total) return `更新素材索引 · ${p.processed ?? 0} / ${p.total}`;
    return p.processed ? `检查文件变动 · 已查看 ${p.processed} 个文件` : '检查文件变动…';
  });

  // ---- 内部 ----
  // 扫描会连续提交多批文件，持续有事件时也要逐步展示新素材。
  const debouncedSkeletonReload = useDebounceFn(reloadSkeleton, 200, { maxWait: 1000 });
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  /** 骨架与视口共用筛选范围，视口补详情时再用 ids 限定候选。 */
  function listParams(): Omit<ItemListRequest, 'offset' | 'limit'> {
    return {
      keywords: query.value.keywords.length > 0 ? query.value.keywords : undefined,
      star: query.value.star,
      color: query.value.color,
      min_side_gte: query.value.size?.kind === 'side' ? query.value.size.min : undefined,
      min_side_lte: query.value.size?.kind === 'side' ? query.value.size.max : undefined,
      min_width: query.value.size?.kind === 'wh' ? query.value.size.minWidth : undefined,
      max_width: query.value.size?.kind === 'wh' ? query.value.size.maxWidth : undefined,
      min_height: query.value.size?.kind === 'wh' ? query.value.size.minHeight : undefined,
      max_height: query.value.size?.kind === 'wh' ? query.value.size.maxHeight : undefined,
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
  function exclusionActive(): boolean {
    if (!isGlobalViewKind(view.value) || query.value.keywords.length || ranked.value) return false;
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

  /** 隐藏集注入（taxonomy store 拉取/接收事件后调用）：全局类视图下成员可能变化 → 重载骨架 */
  function setGlobalFilter(gf: GlobalFilter) {
    globalFilter.value = gf;
  }

  /** 锁占位视图置位（taxonomy 的 onLockedView hook 与 unlock 成功路径调用） */
  function setLockedView(entry: { dimension: 'folder' | 'category' | 'tag'; name: string } | null) {
    lockedView.value = entry;
  }

  function showToast(message: string) {
    toast.value = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.value = null), 3000);
  }

  /** 锁权限收紧时立即撤掉资源名；下一帧 task.progress 按新权限重新填充。 */
  function clearTaskResources() {
    thumbnailProgressVersion++;
    if (taskBacklog.value?.activeResources.length) {
      taskBacklog.value = { ...taskBacklog.value, activeResources: [] };
    }
  }

  function removeTaskResource(id: string) {
    thumbnailProgressVersion++;
    if (!taskBacklog.value) return;
    const activeResources = taskBacklog.value.activeResources.filter((resource) => resource.id !== id);
    if (activeResources.length !== taskBacklog.value.activeResources.length) {
      taskBacklog.value = { ...taskBacklog.value, activeResources };
    }
  }

  function setIndexProgress(p: components['schemas']['IndexBacklog']) {
    indexProgress.value = p.phase ? { pending: p.pending, active: p.active, phase: p.phase, processed: p.processed, total: p.total } : null;
  }

  function setThumbnailProgress(p: components['schemas']['TaskBacklog']) {
    taskBacklog.value = p.pending + p.active > 0 ? { pending: p.pending, active: p.active, activeResources: p.active_resources ?? [] } : null;
  }

  /** SSE 首次连接/重连后分别对齐扫描与缩略图。某一路收到新帧时，另一路仍需采纳快照。 */
  async function syncTaskStatus() {
    const version = ++thumbnailProgressVersion;
    const indexVersion = ++indexProgressVersion;
    try {
      const status = await api.appStatus();
      if (version === thumbnailProgressVersion) setThumbnailProgress(status.thumbnail);
      if (indexVersion === indexProgressVersion) setIndexProgress(status.index);
    } catch {
      if (version === thumbnailProgressVersion) taskBacklog.value = null;
      if (indexVersion === indexProgressVersion) indexProgress.value = null;
    }
  }

  // ---- 初始与查询 ----
  /** viewer 只读；importer 仅允许导入与新建文件夹；editor/admin 由具体端点能力决定。 */
  const viewerMode = ref(false);
  const limitedWrite = ref(false);
  /** 编辑类写入口是否禁用：viewer 与 importer 都禁用；导入入口只看 viewerMode */
  const editLocked = computed(() => viewerMode.value || limitedWrite.value);
  /** 当前连接角色（app/info.role），设置面板的 admin 限定分区据此门禁。 */
  const role = ref<'viewer' | 'importer' | 'editor' | 'admin'>('admin');

  /** app/info 的权限快照就地应用。 */
  function applyAccessInfo(info: Pick<AppInfo, 'role' | 'channel'>): void {
    role.value = info.role;
    viewerMode.value = info.role === 'viewer';
    limitedWrite.value = info.role === 'importer';
  }

  function init(validators: ViewValidators, info: AppInfo, libraryInfo: LibraryInfo, prefs: ViewPrefs) {
    applyAccessInfo(info);
    viewPrefs.value = prefs;
    library.value = libraryInfo;

    // 换库/应用设置重启复用本入口：清掉上一库的会话状态，避免视图/预览/进度指示残留。
    // 视图回退由 restoreView 负责（无记忆时回默认视图），这里只清与库无关的记忆
    query.value = { keywords: [], orderBy: 'modification_time', order: 'desc' };
    searchText.value = '';
    cancelRankedSearch();
    clearSelection();
    // 预览/编辑浮层的会话清理由组件层编排（App.vue runBoot 调 preview store）
    taskBacklog.value = null;
    thumbnailProgressVersion++;
    indexProgressVersion++;
    indexProgress.value = null;

    restoreView(validators);
    applySortForView(view.value); // 恢复的视图应用其记忆的排序
    // 历史栈以恢复后的视图为起点
    nav.resetHistory();
  }

  // ---- 视图导航与排序偏好：拆到 libraryNavigation（独立状态机 + 依赖注入），此处只做接线 ----
  const nav = createViewNavigation({
    view,
    query,
    viewPrefs,
    editLocked,
    library,
    clearSelection,
    resetList: () => void resetList(),
    showToast,
  });
  const { restoreView, applySortForView, setView, correctView, goBack, goForward, canGoBack, canGoForward, persistSortForCurrentView, resetSort } = nav;

  /** Eagle 式侧栏开关：同时显隐左侧栏与右侧检查器 */
  function toggleSidebar() {
    sidebarVisible.value = !sidebarVisible.value;
  }

  /** 筛选工具列开关（TitleBar 漏斗按钮） */
  function toggleFilterBar() {
    filterBarVisible.value = !filterBarVisible.value;
  }

  function setQuery(patch: Partial<QueryState>) {
    Object.assign(query.value, patch);
    if (patch.orderBy !== undefined || patch.order !== undefined) {
      persistSortForCurrentView();
    }
    void resetList();
  }

  /** 搜索框回车提交：按空格拆关键词 */
  function submitSearch() {
    const wasRanked = !!ranked.value;
    cancelRankedSearch();
    const keywords = searchText.value.trim().split(/\s+/).filter(Boolean);
    searchText.value = keywords.join(' ');
    if (wasRanked || searchText.value !== query.value.keywords.join(' ')) setQuery({ keywords });
  }

  function beginSkeletonRequest() {
    pendingDetails.clear();
    windowLoading.value = false;
    return ++skeletonVersion;
  }

  async function resetList() {
    debouncedSkeletonReload.cancel();
    const version = beginSkeletonRequest();
    invalidatedDetailIds.clear();
    clearSelection();
    loading.value = true;
    // 主动切视图/查询：立即撤掉上一视图的卡片、锁占位和滚动总高，远程等待期间不展示旧成员。
    // SSE 后台对齐走 reloadSkeleton，保留现有列表，不经过这条清空路径。
    skeleton.value = [];
    totalSize.value = 0;
    details.value = new Map();
    lockedView.value = taxonomyHooks?.currentLock() ?? null;
    if (lockedView.value) {
      loading.value = false;
      return;
    }
    try {
      const res = await api.itemSkeleton(listParams());
      if (version !== skeletonVersion) {
        return; // 期间已切视图/重载，结果作废
      }
      skeleton.value = res.items;
      totalSize.value = Number(res.total_size);
      details.value = new Map();
      lockedView.value = null; // 查询成功：视图未被锁（或已解锁），锁占位界面退场
      // 不预取固定数量的不可见详情；ItemGrid 挂载/可见区间变化后按实际视口 ensureWindow
    } catch (e) {
      if (version !== skeletonVersion) {
        return; // 旧视图的失败/锁响应同样不得覆盖新视图
      }
      if (e instanceof ApiError && e.code === 'LOCKED') {
        // 进入未解锁的锁定维度视图（或被其他客户端刚上锁）：清空残留内容，
        // taxonomy hook 解析覆盖锁条目后置 lockedView → 内容区切锁占位界面
        skeleton.value = [];
        totalSize.value = 0;
        details.value = new Map();
        selection.value = [];
        taxonomyHooks?.onLockedView();
      } else {
        showToast(errorText(e));
      }
    } finally {
      // 连续切换/后台重载会产生更新版本；旧请求不能提前撤掉新请求的加载态
      if (version === skeletonVersion) {
        loading.value = false;
      }
    }
  }

  // 预览和网格共享在途请求。一次按内容 id 补齐视口内的所有离散缺口，不依赖滚动期间可能变化的全局偏移。
  async function ensureWindow(start: number, end: number) {
    const sk = skeleton.value;
    const to = Math.min(end, sk.length);
    const requests = new Set<Promise<void>>();
    const missing: string[] = [];
    const ids = new Set<string>();
    for (let i = Math.max(0, start); i < to; i++) {
      const key = itemKey(sk[i].id, sk[i].path);
      const pending = pendingDetails.get(key);
      if (pending) requests.add(pending);
      else if (!details.value.has(key)) {
        missing.push(key);
        ids.add(sk[i].id);
      }
    }
    if (missing.length) {
      const request = loadDetails([...ids], missing, skeletonVersion);
      for (const k of missing) pendingDetails.set(k, request);
      requests.add(request);
    }
    await Promise.all(requests);
  }

  async function loadDetails(ids: string[], keys: string[], version: number) {
    windowLoading.value = true;
    try {
      // 同一内容可能跨多行、多文件夹，服务端会展开查询范围内的全部位置。
      const limit = ids.reduce((n, id) => n + (skeletonIndexMap.value.get(id)?.length ?? 0), 0);
      const res = await api.itemList({ ...listParams(), ids, order_by: 'ids', offset: 0, limit });
      if (version !== skeletonVersion) return;
      for (const item of res.items) {
        const key = itemKey(item.id, item.path);
        if (!details.value.has(key) && indexOfKey(key) >= 0) details.value.set(key, item);
      }
    } catch {
      // 失败的区间在下次进入视口时重试。
    } finally {
      if (version === skeletonVersion) {
        for (const key of keys) pendingDetails.delete(key);
        windowLoading.value = pendingDetails.size > 0;
      }
    }
  }

  /**
   * SSE 驱动的骨架重载：条目增删/成员资格/次序以服务端查询为准；详情缓存保留，
   * 已不属于当前视图的条目就地清理。滚动位置不动，内容就地增删。
   * 事件爆发期合并 in-flight 请求：重载进行中再来事件只置脏标记，当前轮结束后补一轮，
   * 避免高频全量骨架请求占满服务端查询。
   */
  let skeletonReloading = false;
  let skeletonDirty = false;

  async function reloadSkeleton() {
    if (skeletonReloading) {
      skeletonDirty = true;
      return;
    }

    skeletonReloading = true;
    try {
      do {
        skeletonDirty = false;
        await reloadSkeletonOnce();
      } while (skeletonDirty);
    } finally {
      skeletonReloading = false;
    }
  }

  async function reloadSkeletonOnce() {
    if (lockedView.value) return;
    const version = beginSkeletonRequest();
    const invalidated = new Set(invalidatedDetailIds);
    try {
      const res = await api.itemSkeleton(listParams());
      if (version !== skeletonVersion) {
        return; // 期间已切视图/重载，结果作废
      }
      skeleton.value = res.items;
      totalSize.value = Number(res.total_size);
      lockedView.value = null;
      const keys = skeletonByKey.value;
      if (selection.value.some((key) => !keys.has(key))) selection.value = selection.value.filter((key) => keys.has(key));
      for (const [key, cached] of details.value) {
        const row = keys.get(key);
        // 旋转保存可能先返回 0×0，而派生完成事件早于新位置进入骨架。
        // 只失效尺寸落后的详情，网格立即显示新骨架，视口按需补回调色板等属性。
        if (!row || invalidated.has(row.id) || (row.width > 0 && row.height > 0 && (cached.width !== row.width || cached.height !== row.height))) {
          details.value.delete(key);
        }
      }
      for (const id of invalidated) {
        invalidatedDetailIds.delete(id);
      }
    } catch (e) {
      if (version !== skeletonVersion) {
        return;
      }
      if (e instanceof ApiError && e.code === 'LOCKED') {
        // 「重新锁定」等场景：当前视图重新被锁 → 回到锁占位界面
        skeleton.value = [];
        totalSize.value = 0;
        details.value = new Map();
        selection.value = [];
        taxonomyHooks?.onLockedView();
        return;
      }
      // 其他失败：下次事件或 SSE 重连再对齐
    } finally {
      // 若后台重载接替了仍在等待的 resetList，由当前请求负责结束其整表加载态
      if (version === skeletonVersion) {
        loading.value = false;
      }
    }
  }

  // ---- 选择（条目以 itemKey 标识，同内容多位置是独立成员） ----
  function replaceSelection(keys: string[]) {
    rangeAnchor = undefined;
    rangeEnd.value = undefined;
    selection.value = keys;
  }

  function select(key: string, mod?: 'range' | 'toggle') {
    if (mod === 'range' && activeKey.value) {
      if (!rangeAnchor || !selectionSet.value.has(rangeAnchor)) rangeAnchor = activeKey.value;
      rangeEnd.value = key;
      selection.value = nextSelection(skeleton.value, [rangeAnchor], key, mod, indexOfKey);
    } else {
      replaceSelection(nextSelection(skeleton.value, selection.value, key, mod, indexOfKey));
    }
  }

  function selectAll() {
    replaceSelection(skeleton.value.map((i) => itemKey(i.id, i.path)));
  }

  function clearSelection() {
    replaceSelection([]);
  }

  /** 同步已有详情。位置变化时，仅重拉仍存在且事件未提供完整详情的缓存位置。 */
  function mergeUpdatedDetails(updated: Item, skelPaths: string[], locationSetChanged: boolean) {
    const updatedKey = itemKey(updated.id, updated.path);
    const keysOfHash = skelPaths.map((path) => itemKey(updated.id, path)).filter((key) => details.value.has(key));
    // 详情仍在路上时，优先采用服务端推送的更新，旧的列表响应只填补缺失项。
    if (pendingDetails.has(updatedKey) && !details.value.has(updatedKey) && skelPaths.includes(updated.path)) details.value.set(updatedKey, updated);
    let taxChanged = false;
    /** 按修改时间排序时 mtime 变化会改次序（重复收藏把时间刷到最新）：骨架需按服务端查询重拉 */
    let orderKeyChanged = false;
    const sortByMtime = query.value.orderBy === 'modification_time';
    if (keysOfHash.length > 0) {
      const map = details.value;
      for (const key of keysOfHash) {
        const prev = map.get(key)!;
        if (taxonomyChanged(prev, updated)) {
          taxChanged = true;
        }
        if (sortByMtime && prev.modification_time !== updated.modification_time) {
          orderKeyChanged = true;
        }
        map.set(key, mergeDetailOnUpdate(prev, updated, key === updatedKey));
      }
      if (locationSetChanged) {
        // 移动、改名后的旧路径交给骨架重载清除，避免向已不存在的位置发起请求。
        const remaining = new Set(updated.paths);
        for (const key of keysOfHash) {
          if (key !== updatedKey && remaining.has(displayPath(splitKey(key).path))) {
            void refetchLocation(key);
          }
        }
      }
    }
    const aggregateChanged = taxChanged && selection.value.length > 1 && keysOfHash.some((key) => selectionSet.value.has(key));
    return { taxChanged, orderKeyChanged, aggregateChanged };
  }

  /** 一批更新不改变行序或路径，整批共用同一份 id 索引，避免逐条复制骨架和重建索引。 */
  function applyUpdatedItems(items: Item[], single: boolean) {
    if (!items.length) return;
    const original = skeleton.value;
    const index = skeletonIndexMap.value;
    let next = original;
    let reload = false;
    let refreshAggregate = false;
    let refreshTaxonomy = false;
    let refreshFolders = false;
    for (const updated of items) {
      const indices = index.get(updated.id) ?? [];
      const skelPaths = indices.map((i) => original[i].path);
      const locationSetChanged = locationSetChangedOf(skelPaths, updated);
      const { taxChanged, orderKeyChanged, aggregateChanged } = mergeUpdatedDetails(updated, skelPaths, locationSetChanged);
      const patch = patchSkeletonOnUpdate(original, indices, updated, next);
      next = patch.next;
      reload ||= shouldReloadOnUpdate({
        locationSetChanged,
        inSkeleton: indices.length > 0,
        skeletonChanged: patch.changed,
        taxonomyChanged: taxChanged,
        orderKeyChanged,
        unfiltered: isUnfilteredView(view.value, query.value),
        exclusionActive: exclusionActive(),
        single,
      });
      refreshAggregate ||= aggregateChanged;
      refreshTaxonomy ||= taxChanged || locationSetChanged;
      refreshFolders ||= locationSetChanged;
    }
    if (next !== original) skeleton.value = next;
    if (reload) void debouncedSkeletonReload();
    if (refreshAggregate) invalidateAggregate();
    if (refreshTaxonomy) taxonomyHooks?.refreshTaxonomy();
    if (refreshFolders) taxonomyHooks?.refreshFolders();
  }

  /** 按条目 key 重拉位置级详情（检测到位置集变化后调用） */
  async function refetchLocation(key: string) {
    const { id, path } = splitKey(key);
    try {
      const before = details.value.get(key);
      const item = await api.itemDetail(id, path);
      if (before && details.value.get(key) === before) details.value.set(key, item);
    } catch {
      // 位置可能已不存在（改名/删除竞态）：交给骨架重载收敛
    }
  }

  /** 防抖骨架重载的公共入口（服务层写操作与 SSE 事件同一条防抖通道，服务层唯一可触发的重载口） */
  function requestSkeletonReload() {
    void debouncedSkeletonReload();
  }

  /** 立即重拉选择集聚合（批量写改变共有特性后，不等选择变化防抖） */
  function refreshSelectionAggregate() {
    void fetchSelectionAggregate();
  }

  // 单条和批量失效共用一次刷新，批量操作按帧处理。
  function invalidateItems(ids: string[]) {
    for (const id of ids) {
      removeTaskResource(id);
      invalidatedDetailIds.add(id);
    }
    void debouncedSkeletonReload();
    taxonomyHooks?.refreshTaxonomy();
    taxonomyHooks?.refreshFolders();
  }

  // ---- SSE ----
  // 事件与副作用的对应关系（不无条件全刷，后台事件爆发期不制造请求风暴）：
  // - item.updated / items.updated：详情/骨架就地更新；位置集变化同时刷新文件夹树与侧栏计数
  // - item.invalidated：完整详情不可公开的降级信号；按 id 失效详情并重查骨架与计数
  // - item.added / items.added / restored / trashed / removed：成员与计数以服务端查询为准 → 防抖重载骨架 + 刷分类计数
  //   （items.added 为扫描导入的批量合并事件，避免逐条事件风暴）；计数/文件夹树刷新经 TaxonomyHooks 转发 taxonomy store
  // - folder.changed：只刷文件夹树（目录结构变化的唯一信号）
  // - task.progress：只更新对应的后台任务指示
  function applyEvent(type: string, payload: unknown) {
    switch (type) {
      case 'item.updated': {
        applyUpdatedItems([payload as Item], true);
        break;
      }
      case 'items.updated': {
        applyUpdatedItems(payload as Item[], false);
        break;
      }
      case 'items.added':
      case 'item.added':
      case 'item.restored':
        // 新 item 的落点（成员/次序）只能以服务端查询为准：防抖重载骨架，视口窗口随后按需补齐
        void debouncedSkeletonReload();
        taxonomyHooks?.refreshTaxonomy();
        taxonomyHooks?.refreshFolders(); // 文件增删改变目录计数（含「全部素材」徽章）
        break;
      case 'item.trashed':
      case 'item.removed': {
        const id = (payload as { id: string }).id;
        removeTaskResource(id);
        // 就地移除该 hash 的全部位置条目（立即反馈）；回收站视图同事件意味着「进来了」，统一以防抖重载兜底
        const indices = skeletonIndexMap.value.get(id);
        if (indices) {
          for (const i of indices) details.value.delete(itemKey(id, skeleton.value[i].path));
          skeleton.value = skeleton.value.filter((s) => s.id !== id);
        }
        selection.value = selection.value.filter((key) => splitKey(key).id !== id);
        void debouncedSkeletonReload();
        taxonomyHooks?.refreshTaxonomy();
        taxonomyHooks?.refreshFolders();
        break;
      }
      case 'task.progress': {
        const p = payload as components['schemas']['TaskProgress'];
        // 积压归零撤掉指示;其余帧更新计数(节流由服务端 500ms 保证)
        if (p.task === 'thumbnail') {
          thumbnailProgressVersion++;
          setThumbnailProgress(p);
        } else if (p.task === 'index') {
          indexProgressVersion++;
          setIndexProgress(p);
        }
        break;
      }
      case 'folder.changed':
        // 目录结构变化（本端操作/外部进程/对账兜底）：走结构事件合并刷新；
        // 与骨架成员和分类/标签计数无关
        taxonomyHooks?.refreshFoldersForStructure();
        break;
      case 'library.updated':
        // 改库显示名广播（本端 PATCH 的回声或其他客户端发起）：就地对齐库信息
        library.value = payload as LibraryInfo;
        break;
      case 'global_filter.changed':
        // 隐藏集变更（负载为完整快照）：由 taxonomy store 就地替换并联动重查
        taxonomyHooks?.onGlobalFilterChanged(payload as GlobalFilter);
        break;
      case 'locks.changed':
        // 锁集变更（负载为名称快照）：taxonomy store 更新锁集（树/面板锁图标）并重查列表
        taxonomyHooks?.onLocksChanged(payload as Locks);
        break;
    }
  }

  return {
    view,
    query,
    skeleton,
    details,
    total,
    totalSize,
    viewTitle,
    loading,
    windowLoading,
    selection,
    selectionSet,
    activeKey,
    indexOfKey,
    replaceSelection,
    skeletonByKey,
    skeletonIndexMap,
    selectionAggregate,
    library,
    thumbSize,
    squareGrid,
    setUserThumbSize,
    searchText,
    ranked,
    rankingBusy,
    searchRanked,
    cancelRankedSearch,
    toast,
    taskBacklog,
    indexProgress,
    indexProgressText,
    sidebarVisible,
    inspectorVisible,
    filterBarVisible,
    viewerMode,
    limitedWrite,
    editLocked,
    role,
    viewPrefs,
    lockedView,
    setLockedView,
    isTrash,
    canGoBack,
    canGoForward,
    currentFolderPath,
    primarySelected,
    hasActiveFilters,
    init,
    resetHistory: nav.resetHistory,
    setView,
    correctView,
    goBack,
    goForward,
    toggleSidebar,
    toggleFilterBar,
    setQuery,
    resetSort,
    submitSearch,
    resetList,
    ensureWindow,
    reloadSkeleton,
    select,
    selectAll,
    clearSelection,
    clearTaskResources,
    syncTaskStatus,
    requestSkeletonReload,
    refreshSelectionAggregate,
    showToast,
    applyEvent,
    invalidateItems,
    setGlobalFilter,
  };
});
