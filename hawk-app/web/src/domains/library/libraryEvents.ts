import type { Ref, ShallowRef } from 'vue';
import type { EventHandlers } from '@/shared/api/events';
import type { GlobalFilter, Item, LibraryInfo, Locks } from '@/shared/types';
import { isUnfilteredView, itemKey, locationSetChangedOf, patchSkeletonOnUpdate, shouldReloadOnUpdate } from './logic/viewLogic';
import type { ItemList } from './itemList';
import type { LibraryQuery } from './query';
import type { createTaskProgress } from './taskProgress';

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

export function createLibraryEvents(
  library: Ref<LibraryInfo | null>,
  search: LibraryQuery,
  list: ItemList,
  progress: ReturnType<typeof createTaskProgress>,
  taxonomy: ShallowRef<TaxonomyHooks | null>,
): Omit<EventHandlers, 'onOpen' | 'onReconnect' | 'onLanAccessChanged'> {
  const { view, query, ranked } = search.bindings;
  const { skeleton, skeletonIndexMap, selection, selectionSet, requestSkeletonReload } = list.bindings;

  /** 一批更新不改变行序或路径，整批共用同一份 id 索引，避免逐条复制骨架和重建索引。 */
  function applyUpdatedItems(items: Item[], single: boolean) {
    if (!items.length) return;
    list.recordUpdates(items);
    const original = skeleton.value;
    const index = skeletonIndexMap.value;
    let next = original;
    let reload = false;
    let refreshAggregate = false;
    let refreshTaxonomy = false;
    let refreshFolders = false;
    const sortByStar = !ranked.value && query.value.orderBy === 'star';
    const sortByMtime = !ranked.value && query.value.orderBy === 'modification_time';
    for (const updated of items) {
      const indices = index.get(updated.id) ?? [];
      const previous = indices.length ? next[indices[0]] : undefined;
      const skelPaths = indices.map((i) => original[i].path);
      const locationSetChanged = locationSetChangedOf(skelPaths, updated);
      const { taxChanged, mtimeChanged, previousDetail } = list.cache.mergeUpdatedDetails(updated, skelPaths, locationSetChanged);
      next = patchSkeletonOnUpdate(original, indices, updated, next);
      reload ||= shouldReloadOnUpdate({
        previous,
        previousDetail,
        updated,
        query: query.value,
        locationSetChanged,
        taxonomyChanged: taxChanged,
        orderKeyChanged: (sortByMtime && mtimeChanged) || (sortByStar && !!previous && previous.star !== updated.star),
        unfiltered: isUnfilteredView(view.value, query.value),
        exclusionActive: search.exclusionActive(),
        single,
      });
      refreshAggregate ||= taxChanged && selection.value.length > 1 && skelPaths.some((path) => selectionSet.value.has(itemKey(updated.id, path)));
      refreshTaxonomy ||= taxChanged || locationSetChanged;
      refreshFolders ||= locationSetChanged;
    }
    if (next !== original) skeleton.value = next;
    if (reload) requestSkeletonReload();
    if (refreshAggregate) list.invalidateAggregate();
    if (refreshTaxonomy) taxonomy.value?.refreshTaxonomy();
    if (refreshFolders) taxonomy.value?.refreshFolders();
  }

  function membershipChanged() {
    requestSkeletonReload();
    taxonomy.value?.refreshTaxonomy();
    taxonomy.value?.refreshFolders();
  }

  function invalidateItems(ids: string[]) {
    if (!ids.length) return;
    const changed = new Set(ids);
    progress.removeTaskResources(changed);
    list.invalidate(changed);
    membershipChanged();
  }

  function removeItem(id: string) {
    invalidateItems([id]);
  }

  return {
    onAdded: membershipChanged,
    onItemsAdded: membershipChanged,
    onRestored: membershipChanged,
    onUpdated: (item) => applyUpdatedItems([item], true),
    onItemsUpdated: (items) => applyUpdatedItems(items, false),
    onInvalidated: invalidateItems,
    onTrashed: removeItem,
    onRemoved: removeItem,
    onTaskProgress: progress.applyProgress,
    onFolderChanged: () => taxonomy.value?.refreshFoldersForStructure(),
    onLibraryUpdated: (info) => {
      library.value = info;
    },
    onGlobalFilterChanged: (filter) => taxonomy.value?.onGlobalFilterChanged(filter),
    onLocksChanged: (locks) => taxonomy.value?.onLocksChanged(locks),
  };
}
