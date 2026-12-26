// 每个 Pinia 实例独立持有会话、查询和分类回调。写操作统一在 actions.ts。
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import { useMediaQuery } from '@vueuse/core';
import type { AppInfo } from '@/shared/api/endpoints';
import type { LibraryInfo, ViewPrefs } from '@/shared/types';
import { hasShell } from '@/shared/lib/platform';
import { loadText, saveText, STORAGE_KEYS } from '@/shared/lib/persist';
import { createItemList } from './itemList';
import { createLibraryEvents, type TaxonomyHooks } from './libraryEvents';
import type { ViewValidators } from './navigation';
import { createLibraryQuery } from './query';
import { createTaskProgress } from './taskProgress';

export const THUMB_SIZE_MIN = 120;
export const THUMB_SIZE_MAX = 280;
export const THUMB_SIZE_STEP = 8;

export type { ViewValidators } from './navigation';

export const useLibraryStore = defineStore('library', () => {
  const sessionId = ref(0);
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

  const sidebarVisible = ref(true);
  const inspectorVisible = ref(loadText(STORAGE_KEYS.inspectorHidden) !== '1');
  watch(inspectorVisible, (visible) => saveText(STORAGE_KEYS.inspectorHidden, visible ? '0' : '1'));
  const filterBarVisible = ref(loadText(STORAGE_KEYS.filterBar) === '1');
  watch(filterBarVisible, (visible) => saveText(STORAGE_KEYS.filterBar, visible ? '1' : '0'));

  /** Eagle 式侧栏开关：同时显隐左侧栏与右侧检查器 */
  function toggleSidebar() {
    sidebarVisible.value = !sidebarVisible.value;
  }

  /** 筛选工具列开关（TitleBar 漏斗按钮） */
  function toggleFilterBar() {
    filterBarVisible.value = !filterBarVisible.value;
  }

  const toast = ref<string | null>(null);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  function showToast(message: string) {
    toast.value = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.value = null), 3000);
  }

  // importer 允许导入和新建文件夹，只有 editor 和 admin 可编辑素材。
  const role = ref<AppInfo['role']>('admin');
  const viewerMode = computed(() => role.value === 'viewer');
  const limitedWrite = computed(() => role.value === 'importer');
  const editLocked = computed(() => viewerMode.value || limitedWrite.value);

  const taxonomy = shallowRef<TaxonomyHooks | null>(null);
  function registerTaxonomyHooks(hooks: TaxonomyHooks) {
    taxonomy.value = hooks;
    return () => {
      if (taxonomy.value === hooks) taxonomy.value = null;
    };
  }

  const search = createLibraryQuery({ library, editLocked, showToast, resetList: (): Promise<void> => list.bindings.resetList() });
  const list = createItemList(search.listParams, taxonomy, showToast);
  const progress = createTaskProgress();
  const events = createLibraryEvents(library, search, list, progress, taxonomy);

  function clearContent() {
    sessionId.value++;
    list.clearList();
    search.clearQuery();
    progress.clearProgress();
    clearTimeout(toastTimer);
    toast.value = null;
  }

  function clearSession() {
    clearContent();
    role.value = 'viewer';
    library.value = null;
    search.bindings.globalFilter.value = { folders: [], categories: [], tags: [] };
  }

  onScopeDispose(clearSession);

  function init(validators: ViewValidators, info: AppInfo, libraryInfo: LibraryInfo, prefs: ViewPrefs) {
    // boot 会先拉取新库的隐藏集和锁。恢复视图时保留这两份快照。
    clearContent();
    role.value = info.role;
    library.value = libraryInfo;
    search.restoreQuery(validators, prefs);
  }

  return {
    ...search.bindings,
    ...list.bindings,
    ...progress.bindings,
    events,
    sessionId,
    init,
    clearSession,
    registerTaxonomyHooks,
    library,
    viewerMode,
    limitedWrite,
    editLocked,
    role,
    toast,
    showToast,
    thumbSize,
    squareGrid,
    setUserThumbSize,
    sidebarVisible,
    inspectorVisible,
    filterBarVisible,
    toggleSidebar,
    toggleFilterBar,
  };
});
