// 视图/查询相关的纯决策逻辑（从 stores/library.ts 抽出以便单测；store 内只做状态接线）。
// 不触碰响应式状态。调用方按批传入骨架快照和补丁副本，统一发布变更。
import type { Item, QueryState, SkeletonItem, ViewPrefs, ViewState } from '@/shared/types';
import { filterCount } from './filters';

/** 全局默认排序（无任何记忆时的回落） */
export const DEFAULT_SORT: Pick<QueryState, 'orderBy' | 'order'> = { orderBy: 'modification_time', order: 'desc' };

/** 名称集合相等比较（标签/分类为无序去重列表） */
export function sameNameSet(a: string[] | undefined, b: string[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((v) => y.includes(v));
}

/** 无过滤的「全部素材」视图：item.updated 不可能改变成员资格（进出回收站有独立事件），可原地更新 */
export function isUnfilteredView(view: ViewState, query: QueryState): boolean {
  return view.kind === 'all' && query.keywords.length === 0 && filterCount(query) === 0;
}

/** 条目 key：同内容（同 hash）多位置在视图中各自成条，前端以 `${id}\n${path}` 唯一定位。
 *  \n 不可能是文件名字符；DOM dataset / JSON 均安全 */
export function itemKey(id: string, path: string): string {
  return `${id}\n${path}`;
}

/** 回收站位置前缀（与后端 LibraryPaths 一致）：位置路径的展示口径要剥掉它（恢复原路径） */
export const TRASH_PREFIX = '.hawk/trash/';

/** 位置路径的展示口径：回收站位置剥掉 trash 前缀，其余原样 */
export function displayPath(p: string): string {
  return p.startsWith(TRASH_PREFIX) ? p.slice(TRASH_PREFIX.length) : p;
}

/** itemKey 的逆运算：拆出内容 id 与库内位置（API 边界用：写操作按 id+path 寻址） */
export function splitKey(key: string): { id: string; path: string } {
  const i = key.indexOf('\n');
  return { id: key.slice(0, i), path: key.slice(i + 1) };
}

/** 选择集的内容 id（去重）：元数据类批量操作（标签/分类/评分）按内容应用一次（同 hash 多位置只算一份） */
export function selectionUniqueIds(selection: readonly string[]): string[] {
  return [...new Set(selection.map((key) => splitKey(key).id))];
}

// 只查选中的位置，详情尚未加载的条目也参与统计。
export function selectionStats(selection: readonly string[], read: (key: string) => Pick<SkeletonItem, 'star' | 'size'> | undefined) {
  let size = 0;
  let star: number | null | undefined;
  for (const key of selection) {
    const row = read(key);
    if (!row) continue;
    size += row.size;
    if (star === undefined) star = row.star;
    else if (star !== row.star) star = null;
  }
  return { size, star: star ?? null };
}

/** 选择集共有文件夹：全部选中条目位于同一目录时返回该目录（"" 为库根），跨目录返回空数组。
 *  纯客户端计算（条目 key 自带位置路径），无需服务端聚合 */
export function commonFoldersOf(selection: readonly string[]): string[] {
  if (selection.length === 0) {
    return [];
  }
  const first = dirOfKey(selection[0]);
  return selection.every((key) => dirOfKey(key) === first) ? [first] : [];
}

function dirOfKey(key: string): string {
  const path = splitKey(key).path;
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
}

/**
 * 解析视图的有效排序：folder 自底向上沿父链继承（子文件夹自己的设置优先），
 * category/tag 无层级直接回落默认；无记忆语义的视图用全局默认
 */
export function resolveSort(v: ViewState, prefs: ViewPrefs): Pick<QueryState, 'orderBy' | 'order'> {
  const hit = (scope: string) => {
    const e = prefs[scope];
    return e ? { orderBy: e.order_by, order: e.order } : undefined;
  };

  if (v.kind === 'category' || v.kind === 'tag') {
    return hit(`${v.kind}:${v.name}`) ?? DEFAULT_SORT;
  }

  if (v.kind === 'folder') {
    for (let dir = v.path; ; dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '') {
      const h = hit(`folder:${dir}`);
      if (h) return h;
      if (dir === '') break;
    }
  }

  return DEFAULT_SORT;
}

// 同一视频的不同副本共用探测结果，MIME 仍由文件路径决定。
export function updatedMedia(prev: SkeletonItem, media: SkeletonItem['media']) {
  const old = prev.media;
  if (!media || prev.resource_kind !== 'video') return old;
  if (
    old?.status === media.status &&
    old.duration_ms === media.duration_ms &&
    old.has_audio === media.has_audio &&
    old.audio_codec === media.audio_codec &&
    old.video_codec === media.video_codec
  )
    return old;
  return old && old.mime_type !== media.mime_type ? { ...media, mime_type: old.mime_type } : media;
}

export function skeletonNeedsPatch(prev: SkeletonItem, updated: SkeletonItem): boolean {
  return prev.star !== updated.star || prev.width !== updated.width || prev.height !== updated.height || updatedMedia(prev, updated.media) !== prev.media;
}

/** 全局类视图（隐藏排除生效的视图）：全部素材/根目录/未分类/未标签；维度自身视图与回收站不排除 */
export function isGlobalViewKind(view: ViewState): boolean {
  return view.kind === 'all' || view.kind === 'root' || view.kind === 'uncategorized' || view.kind === 'untagged';
}

/** 骨架按内容 id 建索引（id → 骨架下标数组；同内容多位置各占一项）。
 *  item.updated 处理链路经它 O(1) 定位相关条目，避免每条事件全扫骨架（批量更新时是 O(n²)） */
export function indexSkeletonById(skeleton: readonly SkeletonItem[]): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (let i = 0; i < skeleton.length; i++) {
    const list = map.get(skeleton[i].id);
    if (list) {
      list.push(i);
    } else {
      map.set(skeleton[i].id, [i]);
    }
  }
  return map;
}

/** item.updated 的位置集变化判定：入参为该 id 的骨架条目路径（调用方经 indexSkeletonById 取）。
 *  骨架 path 与事件 paths 同口径化后比对（回收站视图事件 paths 为原路径投影，骨架 path 剥掉 trash 前缀）；
 *  改名/移动/增删位置都会命中 */
export function locationSetChangedOf(skelPaths: readonly string[], updated: Pick<Item, 'paths'>): boolean {
  return skelPaths.length > 0 && !sameNameSet(skelPaths.map(displayPath), updated.paths);
}

/** item.updated 的分类/标签维度变化判定（内容级，与位置无关） */
export function taxonomyChanged(prev: Pick<Item, 'tags' | 'categories'>, updated: Pick<Item, 'tags' | 'categories'>): boolean {
  return !sameNameSet(prev.tags, updated.tags) || !sameNameSet(prev.categories, updated.categories);
}

/** item.updated 的详情合并：同 hash 全部位置条目同步内容级字段；事件载荷对应的位置条目整体替换
 * （位置级字段 name/ext/size/mtime 仅该条目随全量替换生效），其余位置保留自己的位置级字段 */
export function mergeDetailOnUpdate(prev: Item, updated: Item, isEventLocation: boolean): Item {
  if (isEventLocation) {
    return updated;
  }
  return {
    ...prev,
    tags: updated.tags,
    categories: updated.categories,
    star: updated.star,
    annotation: updated.annotation,
    url: updated.url,
    width: updated.width,
    height: updated.height,
    media: updatedMedia(prev, updated.media),
    palette: updated.palette,
    paths: updated.paths,
    folders: updated.folders,
  };
}

export function createSkeletonSnapshot(rows: SkeletonItem[]) {
  return {
    rows,
    byId: indexSkeletonById(rows),
    cells: rows.map(({ id, path, width, height }) => ({ id: itemKey(id, path), width, height })),
  };
}

type SkeletonSnapshot = ReturnType<typeof createSkeletonSnapshot>;

// 事件不改变顺序和路径。整批共用原索引，只在首次改尺寸时复制布局输入。
export function patchSkeletonOnUpdate(snapshot: SkeletonSnapshot, indices: readonly number[], updated: Item, next = snapshot): SkeletonSnapshot {
  for (const idx of indices) {
    const s = next.rows[idx];
    if (!skeletonNeedsPatch(s, updated)) continue;
    if (next === snapshot) next = { ...snapshot, rows: snapshot.rows.slice() };
    const { star, width, height } = updated;
    next.rows[idx] = { ...s, star, width, height, media: updatedMedia(s, updated.media) };
    if (s.width !== width || s.height !== height) {
      if (next.cells === snapshot.cells) next.cells = snapshot.cells.slice();
      next.cells[idx] = { id: next.cells[idx].id, width, height };
    }
  }
  return next;
}

/** 就地更新卡片后，只有筛选结果、次序或选项计数可能变化时才重新查询。 */
export function shouldReloadOnUpdate(args: {
  previous?: SkeletonItem;
  previousDetail?: Item;
  updated: Item;
  query: QueryState;
  locationSetChanged: boolean;
  taxonomyChanged: boolean;
  /** 排序键变化：次序只能以服务端查询为准 */
  orderKeyChanged?: boolean;
  /** 无过滤视图（全部素材 + 无关键词/评分/颜色）：item.updated 不可能改变成员资格 */
  unfiltered: boolean;
  /** 隐藏排除激活（全局类视图且隐藏集非空）：分类/标签变化可能改变成员资格 */
  exclusionActive: boolean;
  /** 无过滤时，非成员的批量更新（调色板回写等）不重拉。 */
  single: boolean;
}): boolean {
  const { previous, previousDetail, updated, query } = args;
  if (!previous) return !args.unfiltered || args.single;
  if (args.locationSetChanged || args.orderKeyChanged) {
    return true;
  }
  if (args.taxonomyChanged && args.exclusionActive) {
    return true;
  }
  // 筛选格式后，评分菜单的数量也依赖服务端返回的统计。
  if ((query.star !== undefined || query.ext) && previous.star !== updated.star) return true;
  if (query.size && (previous.width !== updated.width || previous.height !== updated.height)) return true;
  // 色差由服务端计算。颜色集合不变时，占比和顺序变化不影响匹配。
  if (query.color) {
    const colors = (item: Item) => item.palette.map((p) => p.color);
    return !previousDetail || !sameNameSet(colors(previousDetail), colors(updated));
  }
  return false;
}

/** 选择集变更：默认单选替换；toggle 反选；range 以末位选中为锚点框选骨架索引区间（双向）。
 *  条目以 itemKey（id+path）标识：同内容多位置在选择集中是独立成员 */
export function nextSelection(
  skeleton: readonly Pick<SkeletonItem, 'id' | 'path'>[],
  selection: readonly string[],
  key: string,
  mod: 'range' | 'toggle' | undefined,
  indexOfKey: (id: string) => number,
): string[] {
  if (mod === 'range' && selection.length > 0) {
    const anchor = selection[selection.length - 1];
    const a = indexOfKey(anchor);
    const b = indexOfKey(key);
    if (a >= 0 && b >= 0) {
      const [from, to] = a < b ? [a, b] : [b, a];
      return skeleton.slice(from, to + 1).map((i) => itemKey(i.id, i.path));
    }
  }
  if (mod === 'toggle') {
    return selection.includes(key) ? selection.filter((s) => s !== key) : [...selection, key];
  }
  return [key];
}
