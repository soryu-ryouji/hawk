import type { ItemFilters, ItemSkeletonResult, QueryState, SkeletonItem } from '@/shared/types';

export const EMPTY_FILTERS = { star: undefined, ext: undefined, color: undefined, size: undefined } satisfies Record<keyof ItemFilters, undefined>;
const keys = Object.keys(EMPTY_FILTERS) as (keyof ItemFilters)[];

export function filterCount(filters: ItemFilters): number {
  let count = 0;
  for (const key of keys) if (filters[key] !== undefined) count++;
  return count;
}

export function filterParams({ star, ext, color, size }: ItemFilters) {
  return {
    star,
    ext,
    color,
    min_side_gte: size?.kind === 'side' ? size.min : undefined,
    min_side_lte: size?.kind === 'side' ? size.max : undefined,
    min_width: size?.kind === 'wh' ? size.minWidth : undefined,
    max_width: size?.kind === 'wh' ? size.maxWidth : undefined,
    min_height: size?.kind === 'wh' ? size.minHeight : undefined,
    max_height: size?.kind === 'wh' ? size.maxHeight : undefined,
  };
}

// 以实际发给服务端的区间比较，重复点档位或点「应用」不会重置列表。
export function sameQuery(a: QueryState, b: QueryState): boolean {
  if (a.orderBy !== b.orderBy || a.order !== b.order || a.keywords.join(' ') !== b.keywords.join(' ')) return false;
  const x = filterParams(a);
  const y = filterParams(b);
  return (Object.keys(x) as (keyof typeof x)[]).every((key) => x[key] === y[key]);
}

// 没有按评分或格式缩小范围时，现有骨架就是完整候选集。首次展开菜单时才遍历。
export function countOptions(rows: SkeletonItem[]): NonNullable<ItemSkeletonResult['filter_counts']> {
  const stars = [0, 0, 0, 0, 0, 0];
  const extensions: Record<string, number> = Object.create(null);
  for (const row of rows) {
    stars[row.star]++;
    const dot = row.path.lastIndexOf('.');
    if (dot <= row.path.lastIndexOf('/') + 1 || dot === row.path.length - 1) continue;
    const ext = row.path.slice(dot + 1).toLowerCase();
    extensions[ext] = (extensions[ext] ?? 0) + 1;
  }
  return { stars, extensions };
}
