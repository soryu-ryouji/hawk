import { computed, ref, shallowRef, type ShallowRef } from 'vue';
import { useDebounceFn } from '@vueuse/core';
import { api } from '@/shared/api/endpoints';
import { ApiError } from '@/shared/api/client';
import type { Item, ItemSkeletonResult, SkeletonItem } from '@/shared/types';
import { errorText } from '@/shared/lib/storeUtil';
import { countOptions } from './logic/filters';
import { createSkeletonSnapshot, splitKey, updatedMedia } from './logic/viewLogic';
import { createDetailCache } from './detailCache';
import { createSelection } from './selection';
import type { LibraryQuery } from './query';
import type { TaxonomyHooks } from './libraryEvents';

interface SkeletonRequest {
  controller: AbortController;
  background: boolean;
  dirty: boolean;
  updates: Map<string, Pick<SkeletonItem, 'width' | 'height' | 'star' | 'media'>>;
}

export function createItemList(listParams: LibraryQuery['listParams'], taxonomy: ShallowRef<TaxonomyHooks | null>, showToast: (message: string) => void) {
  /** 当前视图全量骨架（id/path/width/height/star，与 item/list 同查询同排序）：布局与滚动条总高的唯一依据。
   *  同内容（同 hash）多位置各自成条，条目唯一标识为 itemKey(id, path)，selection/details 均以它为键 */
  const snapshot = shallowRef(createSkeletonSnapshot([]));
  const skeleton = computed({
    get: () => snapshot.value.rows,
    set: (rows: SkeletonItem[]) => {
      snapshot.value = createSkeletonSnapshot(rows);
    },
  });
  const skeletonIndexMap = computed(() => snapshot.value.byId);
  const gridCells = computed(() => snapshot.value.cells);
  /** 当前视图（含筛选）未分页的全量字节数合计，检查器「分区状态」用 */
  const totalSize = ref(0);
  /** 整表（骨架）加载中 */
  const loading = ref(false);
  const serverCounts = shallowRef<ItemSkeletonResult['filter_counts']>();
  const filterCounts = computed(() => serverCounts.value ?? countOptions(skeleton.value));
  const lockedView = ref<ReturnType<TaxonomyHooks['currentLock']>>(null);
  const total = computed(() => skeleton.value.length);

  function indexOfKey(key: string | undefined) {
    if (!key) return -1;
    const { id, path } = splitKey(key);
    return skeletonIndexMap.value.get(id)?.find((i) => skeleton.value[i].path === path) ?? -1;
  }

  const cache = createDetailCache(skeleton, skeletonIndexMap, listParams);
  const { exclude, reconcileSelection, invalidateAggregate, ...selected } = createSelection(skeleton, indexOfKey);
  const primarySelected = computed(() => {
    const key = selected.activeKey.value;
    return key ? (cache.details.value.get(key) ?? null) : null;
  });

  function setLockedView(entry: typeof lockedView.value) {
    lockedView.value = entry;
  }

  let active: SkeletonRequest | undefined;
  // 扫描会连续提交多批文件，持续有事件时也要逐步展示新素材。
  const debouncedSkeletonReload = useDebounceFn(reloadSkeleton, 200, { maxWait: 1000 });

  function replaceSkeleton(result?: ItemSkeletonResult) {
    skeleton.value = result?.items ?? [];
    totalSize.value = Number(result?.total_size ?? 0);
    serverCounts.value = result?.filter_counts;
  }

  // 切换查询、重新上锁和切库都必须先撤回旧成员。后台刷新不会走这里。
  function clearList() {
    debouncedSkeletonReload.cancel();
    active?.controller.abort();
    active = undefined;
    loading.value = false;
    lockedView.value = null;
    cache.clear();
    selected.clearSelection();
    replaceSkeleton();
  }

  async function resetList() {
    clearList();
    lockedView.value = taxonomy.value?.currentLock() ?? null;
    if (lockedView.value) return;
    loading.value = true;
    await fetchSkeleton(false);
  }

  function requestSkeletonReload() {
    void debouncedSkeletonReload();
  }

  async function reloadSkeleton() {
    if (lockedView.value) return;
    if (active?.background) {
      active.dirty = true;
      return;
    }
    // 首屏查询期间已收到增量，改用更新的快照结束 loading。
    active?.controller.abort();
    await fetchSkeleton(true);
  }

  function invalidate(ids: ReadonlySet<string>) {
    // 被移入受限位置的行连文件名都不应保留。旧快照也不能把它们带回来。
    active?.controller.abort();
    active = undefined;
    cache.invalidate(ids);
    exclude(ids);
    let removedBytes = 0;
    let removed = false;
    for (const id of ids) {
      for (const i of skeletonIndexMap.value.get(id) ?? []) {
        removed = true;
        removedBytes += skeleton.value[i].size;
      }
    }
    if (removed) {
      skeleton.value = skeleton.value.filter((s) => !ids.has(s.id));
      totalSize.value = Math.max(0, totalSize.value - removedBytes);
      serverCounts.value = undefined;
    }
  }

  // 实时事件可能先于旧快照到达。只保留当前请求期间更新的骨架字段。
  function recordUpdates(items: Item[]) {
    if (!active) return;
    for (const { id, star, width, height, media } of items) active.updates.set(id, { star, width, height, media });
  }

  function applySnapshot(result: ItemSkeletonResult, request: SkeletonRequest) {
    if (request.updates.size) {
      for (const row of result.items) {
        const patch = request.updates.get(row.id);
        if (patch) Object.assign(row, patch, { media: updatedMedia(row, patch.media) });
      }
    }
    replaceSkeleton(result);
    if (!request.background) return;
    const keys = new Map<string, SkeletonItem>();
    const cells = gridCells.value;
    for (let i = 0; i < result.items.length; i++) keys.set(cells[i].id, result.items[i]);
    reconcileSelection(keys);
    cache.reconcile(keys);
    // 检查器可能仍显示已滚出视口的单选项。
    if (selected.selection.value.length === 1 && !primarySelected.value) {
      const i = indexOfKey(selected.activeKey.value);
      if (i >= 0) void cache.ensureWindow(i, i + 1);
    }
  }

  async function fetchSkeleton(background: boolean) {
    const request: SkeletonRequest = { controller: new AbortController(), background, dirty: false, updates: new Map() };
    active = request;
    const { signal } = request.controller;
    do {
      request.dirty = false;
      request.updates.clear();
      const params = listParams();
      try {
        const result = await api.itemSkeleton({ ...params, include_filter_counts: params.star !== undefined || params.ext !== undefined }, signal);
        if (signal.aborted) return;
        applySnapshot(result, request);
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof ApiError && e.code === 'LOCKED') {
          clearList();
          taxonomy.value?.onLockedView();
          return;
        }
        // 后台网络错误保留上次结果，等待下一次事件或重连。
        if (loading.value) showToast(errorText(e));
      }
      if (active !== request) return;
      loading.value = false;
    } while (request.dirty);
    active = undefined;
  }

  return {
    snapshot,
    invalidate,
    recordUpdates,
    clearList,
    cache,
    invalidateAggregate,
    bindings: {
      ...selected,
      primarySelected,
      details: cache.details,
      windowLoading: cache.windowLoading,
      ensureWindow: cache.ensureWindow,
      skeleton,
      gridCells,
      skeletonIndexMap,
      indexOfKey,
      total,
      totalSize,
      filterCounts,
      loading,
      lockedView,
      setLockedView,
      resetList,
      reloadSkeleton,
      requestSkeletonReload,
    },
  };
}

export type ItemList = ReturnType<typeof createItemList>;
