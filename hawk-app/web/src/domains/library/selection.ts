import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import { useDebounceFn } from '@vueuse/core';
import { api } from '@/shared/api/endpoints';
import type { SkeletonItem } from '@/shared/types';
import { itemKey, nextSelection, selectionUniqueIds, splitKey } from './logic/viewLogic';

export function createSelection(skeleton: Ref<SkeletonItem[]>, indexOfKey: (key: string) => number) {
  const selection = shallowRef<string[]>([]);
  // Shift 连选时起点固定，焦点跟随最后一次操作，即使向前选中或详情尚未加载。
  let rangeAnchor: string | undefined;
  const rangeEnd = ref<string>();
  const activeKey = computed(() => (rangeEnd.value && selectionSet.value.has(rangeEnd.value) ? rangeEnd.value : selection.value.at(-1)));
  const selectionSet = computed(() => new Set(selection.value));

  /** 选择集的共有特性（标签/分类交集）：多选面板数据源。
   *  详情缓存只覆盖视口窗口，交集由服务端 item/aggregate 全量计算；选择集 ≤1 时为 null */
  const selectionAggregate = ref<{ tags: string[]; categories: string[] } | null>(null);
  let aggregateRequest: AbortController | undefined;
  const scheduleAggregate = useDebounceFn(refreshSelectionAggregate, 200);

  function cancelAggregate() {
    scheduleAggregate.cancel();
    aggregateRequest?.abort();
    aggregateRequest = undefined;
  }

  function invalidateAggregate() {
    cancelAggregate();
    selectionAggregate.value = null;
    if (selection.value.length > 1) void scheduleAggregate();
  }

  // 同一内容可能还有公开副本。重查前暂时撤下，用户改选后不再恢复。
  let beforeInvalidation: string[] | undefined;
  watch(
    selection,
    () => {
      beforeInvalidation = undefined;
      invalidateAggregate();
    },
    { flush: 'sync' },
  );
  onScopeDispose(cancelAggregate);

  function exclude(ids: ReadonlySet<string>) {
    const visible = selection.value.filter((key) => !ids.has(splitKey(key).id));
    if (visible.length === selection.value.length) return;
    const previous = beforeInvalidation ?? selection.value;
    selection.value = visible;
    beforeInvalidation = previous;
  }

  function reconcileSelection(keys: ReadonlyMap<string, SkeletonItem>) {
    const previous = beforeInvalidation ?? selection.value;
    if (beforeInvalidation || previous.some((key) => !keys.has(key))) selection.value = previous.filter((key) => keys.has(key));
  }

  async function refreshSelectionAggregate() {
    cancelAggregate();
    if (selection.value.length < 2) return;
    const request = new AbortController();
    aggregateRequest = request;
    try {
      const res = await api.itemAggregate(selectionUniqueIds(selection.value), request.signal);
      if (!request.signal.aborted) {
        selectionAggregate.value = { tags: res.common_tags, categories: res.common_categories };
      }
    } catch {
      // 下次选择变更或批量操作完成时重新对齐。
    } finally {
      if (aggregateRequest === request) aggregateRequest = undefined;
    }
  }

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

  return {
    selection,
    selectionSet,
    activeKey,
    selectionAggregate,
    replaceSelection,
    select,
    selectAll,
    clearSelection,
    exclude,
    reconcileSelection,
    invalidateAggregate,
    refreshSelectionAggregate,
  };
}
