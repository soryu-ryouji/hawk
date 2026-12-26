// 素材写入与 SSE 事件共用列表更新和侧栏刷新入口。
import { api, type ItemPatch } from '@/shared/api/endpoints';
import { hasUnlockTicket, unlockGeneration } from '@/shared/api/client';
import { errorText } from '@/shared/lib/storeUtil';
import { splitKey, selectionUniqueIds } from './logic/viewLogic';
import { useLibraryStore } from './store';
import { useTaxonomyStore } from '@/domains/taxonomy';

/** 切库会复用同一个 store。旧库的请求可以完成，但不能继续写入下一库或更新其界面。 */
function beginWrite() {
  const store = useLibraryStore();
  const session = store.sessionId;
  const current = () => session === store.sessionId;
  function report(error: unknown) {
    if (current()) store.showToast(errorText(error));
  }
  return { store, current, report };
}

/** 更新素材参数（名称/标签/评分/备注/URL/移动）：与实时事件共用同一处理函数 */
export async function updateItem(id: string, patch: ItemPatch, path?: string, onError?: (message: string) => void): Promise<boolean> {
  const { store, current } = beginWrite();
  const taxonomy = useTaxonomyStore();
  const generation = unlockGeneration;
  try {
    const updated = await api.itemUpdate(id, patch, path);
    if (!current() || generation !== unlockGeneration) return false;
    // 写入成功可能回显刚移入的锁内目标。不能将它作为公开详情合并到旧卡片。
    if (
      !hasUnlockTicket() &&
      ((patch.folder_path && taxonomy.isLocked('folder', patch.folder_path)) ||
        updated.tags.some((tag) => taxonomy.isLocked('tag', tag)) ||
        updated.categories.some((category) => taxonomy.isLocked('category', category)))
    ) {
      store.events.onInvalidated([id]);
      return true;
    }
    store.events.onUpdated(updated);
    if (patch.folder_path !== undefined) {
      // 单条移动不经过批量入口，显式刷新文件夹树与根目录等智能计数
      taxonomy.refreshFoldersSoon();
      taxonomy.refreshTaxonomySoon();
    }
    return true;
  } catch (e) {
    if (current() && generation === unlockGeneration) (onError ?? store.showToast)(errorText(e));
    return false;
  }
}

/** 每张卡片代表一个位置，删除和还原都按选区快照逐个处理。 */
async function changeSelectedLocations(change: typeof api.itemDelete) {
  const { store, current, report } = beginWrite();
  const keys = [...store.selection];
  for (const key of keys) {
    const { id, path } = splitKey(key);
    try {
      await change(id, path);
    } catch (e) {
      report(e);
    }
    if (!current()) return;
  }
  store.clearSelection();
  store.requestSkeletonReload();
}

export function trashSelected() {
  return changeSelectedLocations(api.itemDelete);
}

export function restoreSelected() {
  return changeSelectedLocations(api.itemRestore);
}

/** 删除单个文件位置（Inspector 文件位置列表）：item 其余位置保留；
 *  删除后经 SSE item.updated 就地刷新，最后一个库内位置被删时按整项回收 */
export async function deleteLocation(id: string, path: string) {
  const { report } = beginWrite();
  try {
    await api.itemDelete(id, path);
  } catch (e) {
    report(e);
  }
}

export async function clearTrash() {
  const { store, current, report } = beginWrite();
  try {
    await api.trashClear();
    if (current() && store.isTrash) {
      store.requestSkeletonReload();
    }
  } catch (e) {
    report(e);
  }
}

/** 改库显示名（当前库）：写库内 config.toml 的 name；成功后就地更新库信息并返回 true */
export async function renameLibrary(name: string): Promise<boolean> {
  const { store, current, report } = beginWrite();
  try {
    const library = await api.libraryRename(name);
    if (!current()) return false;
    store.library = library;
    return true;
  } catch (e) {
    report(e);
    return false;
  }
}

/** 周期兜底重扫开关（库级设置，写 .hawk/config.toml 的 [scan]）：保存即热生效 */
export async function setPeriodicRescan(periodic: boolean) {
  const { store, current, report } = beginWrite();
  try {
    const library = await api.libraryScanSet({ periodic });
    if (current()) store.library = library;
  } catch (e) {
    report(e);
  }
}

/** 手动「重新扫描」：强制遍历文件做复用判定（不读文件内容），拾取监听漏掉的新增/删除；
 *  path 缺省 = 整库，指定时只重扫该文件夹子树 */
export async function rescanFiles(path?: string, label?: string) {
  const { store, current, report } = beginWrite();
  try {
    await api.rescan(path);
    if (!current()) return;
    store.showToast(path ? `正在重新扫描「${label ?? path}」…` : '正在重新扫描素材库…');
  } catch (e) {
    report(e);
  }
}

/** 按范围刷新派生缓存（补缺失模式）：修复 0 × 0 宽高、缺失缩略图/调色板；修复项经 item.updated 自动刷新。
 *  附带消失对账：源文件已删但索引残留的失效位置会被清除（watcher 漏事件时的手动收敛入口） */
export async function refreshCache(type: 'folder' | 'category' | 'tag' | 'library', value?: string, label?: string) {
  const { store, current, report } = beginWrite();
  try {
    const res = await api.refreshCache(type, value);
    if (!current()) return;
    const parts: string[] = [];
    if (res.removed > 0) {
      parts.push(`已清除 ${res.removed} 个失效位置`);
    }
    parts.push(res.dispatched > 0 ? `正在刷新「${label ?? type}」缓存（${res.dispatched} 项）` : `「${label ?? type}」缓存完整`);
    store.showToast(parts.join('，'));
    if (res.removed > 0) {
      store.requestSkeletonReload();
    }
  } catch (e) {
    report(e);
  }
}

/** 索引体检：清除不该在索引里的条目（隐藏文件 / ignore 命中 / 源文件已删的残留），
 *  只清索引不动磁盘文件；清除项经 item 丢失事件自动从界面消失 */
export async function cleanupIndex() {
  const { store, current, report } = beginWrite();
  try {
    const res = await api.cleanupIndex();
    if (!current()) return;
    const parts: string[] = [];
    if (res.removed > 0) {
      const detail = [
        res.hidden > 0 ? `隐藏文件 ${res.hidden}` : '',
        res.ignored > 0 ? `ignore 命中 ${res.ignored}` : '',
        res.missing > 0 ? `已删文件残留 ${res.missing}` : '',
      ]
        .filter(Boolean)
        .join('、');
      parts.push(`已清除 ${res.removed} 个错误条目（${detail}）`);
      store.requestSkeletonReload();
    } else {
      parts.push(`已检查 ${res.checked} 项，索引正常`);
    }
    store.showToast(parts.join('，'));
  } catch (e) {
    report(e);
  }
}

/** 为全部选中项追加分类(内容级：同 hash 多位置只应用一次)。
 *  已有该分类的 id 从已加载详情一次构建（未加载的由服务端空操作跳过，不为过滤拉全量详情） */
export async function addCategoryToSelected(name: string) {
  const store = useLibraryStore();
  const existing = new Set([...store.details.values()].filter((i) => i.categories.includes(name)).map((i) => i.id));
  const ids = selectionUniqueIds(store.selection).filter((id) => !existing.has(id));
  await batchUpdate(ids, { add_categories: [name] });
}

/** 为全部选中项追加标签(同 addCategoryToSelected 的过滤策略) */
export async function addTagToSelected(tag: string) {
  const store = useLibraryStore();
  const existing = new Set([...store.details.values()].filter((i) => i.tags.includes(tag)).map((i) => i.id));
  const ids = selectionUniqueIds(store.selection).filter((id) => !existing.has(id));
  await batchUpdate(ids, { add_tags: [tag] });
}

/** 将全部选中项移动到目标文件夹(位置级：每位置各移;空字符串为根目录);已在目标文件夹的位置跳过;完成后立即刷新文件夹树 */
export async function moveSelectedToFolder(path: string) {
  const store = useLibraryStore();
  const targets = store.selection
    .map((key) => splitKey(key))
    .filter(({ path: p }) => {
      const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
      return dir !== path;
    });
  await batchUpdate(
    targets.map((t) => t.id),
    { paths: targets.map((t) => t.path), folder_path: path },
  );
}

/** 批量设置选中项评分(内容级去重;多选面板与右键菜单共用) */
export async function setStarForSelected(star: number) {
  const store = useLibraryStore();
  await batchUpdate(selectionUniqueIds(store.selection), { star });
}

/** 从全部选中项移除标签（共有标签 × 摘除）；完成后立即刷新聚合与计数 */
export async function removeTagFromSelected(tag: string) {
  const store = useLibraryStore();
  await batchUpdate(selectionUniqueIds(store.selection), { remove_tags: [tag] });
}

/** 从全部选中项移除分类（共有分类 × 摘除） */
export async function removeCategoryFromSelected(name: string) {
  const store = useLibraryStore();
  await batchUpdate(selectionUniqueIds(store.selection), { remove_categories: [name] });
}

/** 批量端点统一入口：内容不存在、移动失败与同名冲突分项提示，不整体失败 */
async function batchUpdate(ids: string[], patch: Parameters<typeof api.itemBatchUpdate>[1]) {
  if (ids.length === 0) return;
  const { store, current, report } = beginWrite();
  const moving = patch.folder_path !== undefined;
  const taxonomy = moving || patch.add_categories || patch.add_tags || patch.remove_categories || patch.remove_tags ? useTaxonomyStore() : null;
  try {
    const res = await api.itemBatchUpdate(ids, patch);
    if (!current()) return;
    // 其他客户端由 SSE item.invalidated 对齐；发起端再按响应补一次，SSE 暂断时也能清理旧卡片和选区。
    if (moving && res.updated > 0) {
      store.requestSkeletonReload();
    }
    const parts: string[] = [];
    if (res.conflicts.length > 0) {
      // 同名冲突跳过的项：给出具体文件名与原因，不再只说「未处理」
      const names = res.conflicts.slice(0, 3).join('、');
      const more = res.conflicts.length > 3 ? ` 等 ${res.conflicts.length} 个` : '';
      parts.push(`${names}${more}：目标文件夹已存在同名文件`);
    }
    const skipped = res.missing_ids.length;
    if (skipped > 0) {
      parts.push(`${skipped} 个未处理`);
    }
    if (parts.length) store.showToast(parts.join('，'));
    // 批量写可能改变了选择集的共有特性（加/摘标签分类）→ 立即重拉聚合（不等防抖）
    if (store.selection.length > 1) {
      store.refreshSelectionAggregate();
    }
  } catch (e) {
    report(e);
  }
  if (taxonomy && current()) {
    if (moving) taxonomy.refreshFoldersSoon();
    taxonomy.refreshTaxonomySoon();
  }
}
