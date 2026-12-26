import { ref, type Ref } from 'vue';
import { api } from '@/shared/api/endpoints';
import type { Item, SkeletonItem } from '@/shared/types';
import { displayPath, itemKey, mergeDetailOnUpdate, splitKey, taxonomyChanged } from './logic/viewLogic';
import type { LibraryQuery } from './query';

interface PendingDetail {
  request: Promise<void>;
  batch: symbol;
  rows: SkeletonItem[];
  updated?: Item;
}

function dimensionsChanged(before: Pick<SkeletonItem, 'width' | 'height'>, row: SkeletonItem) {
  return row.width > 0 && row.height > 0 && (before.width !== row.width || before.height !== row.height);
}

// 请求按内容 id 合并。文件名、时间和缓存键仍属于各自的位置。
export function createDetailCache(skeleton: Ref<SkeletonItem[]>, index: Ref<Map<string, number[]>>, listParams: LibraryQuery['listParams']) {
  const details = ref(new Map<string, Item>());
  const windowLoading = ref(false);
  const pending = new Map<string, PendingDetail>();
  let controller = new AbortController();

  function clear() {
    controller.abort();
    controller = new AbortController();
    pending.clear();
    details.value = new Map();
    windowLoading.value = false;
  }

  function invalidate(ids: ReadonlySet<string>) {
    for (const id of ids) {
      pending.delete(id);
      for (const i of index.value.get(id) ?? []) details.value.delete(itemKey(id, skeleton.value[i].path));
    }
    windowLoading.value = pending.size > 0;
  }

  function reconcile(keys: ReadonlyMap<string, SkeletonItem>) {
    for (const [key, cached] of details.value) {
      const row = keys.get(key);
      if (!row || dimensionsChanged(cached, row) || cached.star !== row.star) details.value.delete(key);
    }
    // 刷新期间允许继续滚动。保留未变化的请求，位置增减时重新计算该 id 的返回条数。
    for (const [id, { rows }] of pending) {
      if (
        rows.length !== index.value.get(id)?.length ||
        rows.some((old) => {
          const row = keys.get(itemKey(id, old.path));
          return !row || dimensionsChanged(old, row) || old.star !== row.star;
        })
      )
        pending.delete(id);
    }
    windowLoading.value = pending.size > 0;
  }

  // 预览和网格共享在途请求。一次按内容 id 补齐视口内的所有离散缺口，不依赖滚动期间可能变化的全局偏移。
  async function ensureWindow(start: number, end: number) {
    const sk = skeleton.value;
    const to = Math.min(end, sk.length);
    const requests = new Set<Promise<void>>();
    const ids = new Set<string>();
    for (let i = Math.max(0, start); i < to; i++) {
      const { id, path } = sk[i];
      if (details.value.has(itemKey(id, path))) continue;
      const existing = pending.get(id);
      if (existing) requests.add(existing.request);
      else ids.add(id);
    }
    if (ids.size) {
      const batch = Symbol();
      const request = loadDetails([...ids], batch, controller.signal);
      for (const id of ids) {
        const rows = (index.value.get(id) ?? []).map((i) => sk[i]);
        pending.set(id, { request, batch, rows });
      }
      requests.add(request);
    }
    await Promise.all(requests);
  }

  async function loadDetails(ids: string[], batch: symbol, signal: AbortSignal) {
    windowLoading.value = true;
    try {
      const limit = ids.reduce((n, id) => n + (index.value.get(id)?.length ?? 0), 0);
      const res = await api.itemList({ ...listParams(), ids, order_by: 'ids', offset: 0, limit }, signal);
      if (signal.aborted) return;
      for (const item of res.items) {
        const entry = pending.get(item.id);
        if (entry?.batch !== batch || !entry.rows.some((row) => row.path === item.path)) continue;
        const key = itemKey(item.id, item.path);
        if (details.value.has(key)) continue;
        const { updated } = entry;
        details.value.set(key, updated ? mergeDetailOnUpdate(item, updated, item.path === updated.path) : item);
      }
    } catch {
      // 失败的区间在下次进入视口时重试。
    } finally {
      for (const id of ids) if (pending.get(id)?.batch === batch) pending.delete(id);
      windowLoading.value = pending.size > 0;
    }
  }

  function mergeUpdatedDetails(updated: Item, paths: string[], locationsChanged: boolean) {
    const entry = pending.get(updated.id);
    if (entry) entry.updated = updated;
    const remaining = locationsChanged ? new Set(updated.paths) : null;
    let previousDetail: Item | undefined;
    let taxChanged = false;
    let mtimeChanged = false;
    for (const path of paths) {
      const key = itemKey(updated.id, path);
      const before = details.value.get(key);
      const sameLocation = path === updated.path;
      if (!before) {
        if (entry && sameLocation) details.value.set(key, updated);
        continue;
      }
      previousDetail ??= before;
      taxChanged ||= taxonomyChanged(before, updated);
      mtimeChanged ||= sameLocation && before.modification_time !== updated.modification_time;
      details.value.set(key, mergeDetailOnUpdate(before, updated, sameLocation));
      if (!sameLocation && remaining?.has(displayPath(path))) void refetchLocation(key);
    }
    return { previousDetail, taxChanged, mtimeChanged };
  }

  /** 按条目 key 重拉位置级详情（检测到位置集变化后调用） */
  async function refetchLocation(key: string) {
    const { id, path } = splitKey(key);
    try {
      const before = details.value.get(key);
      const { signal } = controller;
      const item = await api.itemDetail(id, path, signal);
      if (!signal.aborted && before && details.value.get(key) === before) details.value.set(key, item);
    } catch {
      // 位置可能已不存在（改名/删除竞态）：交给骨架重载收敛
    }
  }

  return {
    details,
    windowLoading,
    ensureWindow,
    clear,
    invalidate,
    reconcile,
    mergeUpdatedDetails,
  };
}
