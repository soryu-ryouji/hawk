// 网格布局的共享常量与算法（ItemGrid 的行布局数学 + ItemCard 的卡片样式共同消费）。
// 单一来源：改这里即全局生效，ItemCard 通过根元素 CSS 变量接收（避免「两处必须一致」的隐式耦合）。
// 齐行布局纯函数（layoutRows）与本文件同处，避免文件碎片化。
import type { SkeletonItem } from '@/shared/types';

/** 行间距（ItemGrid .row 的 gap 与行推进共用） */
export const GRID_GAP = 10;

/** 卡片下方固定一行文件名、一行尺寸。 */
export const CARD_META_H = 40;

/** 按内容区坐标查第一个相交行，供虚拟窗口、方向键和框选共用。 */
export function firstRowAt(rows: LayoutRow[], y: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].y + rows[mid].height <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 布局输入的骨架最小形状（store 骨架经 Number 强转后传入） */
export interface SkeletonLike {
  id: string;
  width: number;
  height: number;
  star: number;
  /** 不参与布局计算，仅透传给视频卡片/占位角标。 */
  resourceKind?: SkeletonItem['resource_kind'];
  durationMs?: number | null;
}

export interface LayoutCell {
  id: string;
  width: number;
  height: number;
  star: number;
  resourceKind?: SkeletonItem['resource_kind'];
  durationMs?: number | null;
}

export interface LayoutRow {
  key: string;
  cells: LayoutCell[];
  y: number;
  height: number;
  /** 行内条目在骨架中的索引区间 [startIdx, endIdx)，视口窗口按它向 store 补数据 */
  startIdx: number;
  endIdx: number;
}

/**
 * 自适应布局按宽高比装行。遇到会被过度放大的行时，比较多放一张的行高。
 * 等大网格用相同的行坐标、键盘导航与框选逻辑，末行也按整行列宽排版。
 * 只依赖骨架 + 卡片尺寸 + 容器宽：详情缓存变化不触发全量重排（大库上每次窗口拉取都重排太贵）。
 * 行宽绝不超出容器：fitH（按容器宽反推）是硬顶，任何夹紧结果都不得宽于它（移动端窄屏遇全景图
 * 宽行时，0.5×下限/末行规则会把行推出视口）；非末行 0.5×–1.75× 夹紧（防过高/过矮），末行保持目标高。
 * 0 × 0 骨架（宽高未就绪）按 1:1 兜底。
 */
export function layoutRows(
  sk: readonly SkeletonLike[],
  containerWidth: number,
  targetH: number,
  opts: { gap?: number; metaH?: number; square?: boolean } = {},
): LayoutRow[] {
  const gap = opts.gap ?? GRID_GAP;
  const metaH = opts.metaH ?? CARD_META_H;
  const width = containerWidth;
  const rows: LayoutRow[] = [];
  let y = 0;
  if (opts.square) {
    const columns = Math.max(1, Math.round((width + gap) / (targetH + gap)));
    const size = Math.max(1, Math.floor((width + gap) / columns - gap));
    for (let i = 0; i < sk.length; i += columns) {
      const cells = sk.slice(i, i + columns).map((s) => ({ ...s, width: size, height: size }));
      rows.push({ key: cells[0].id, cells, y, height: size + metaH, startIdx: i, endIdx: i + cells.length });
      y += size + metaH + gap;
    }
    return rows;
  }
  let row: { idx: number; id: string; ratio: number; star: number; resourceKind?: SkeletonItem['resource_kind']; durationMs?: number | null }[] = [];
  let ratiosSum = 0;

  const flush = (isLast: boolean) => {
    if (row.length === 0) {
      return;
    }
    const fitH = (width - (row.length - 1) * gap) / ratiosSum;
    const ideal = isLast ? targetH : Math.min(Math.max(fitH, targetH * 0.5), targetH * 1.75);
    const h = Math.max(1, Math.floor(Math.min(ideal, fitH)));
    // 逐格四舍五入的累计误差最多让行宽超出容器 (n-1)/2 px（fitH 只保证浮点行宽不超）。
    // 网格是 overflow-y:auto 的滚动容器（overflow-x 因此也是 auto），超 1px 就会冒出横向
    // 滚动条：滚动条占用高度 → ResizeObserver 报视口变矮 → 虚拟渲染换渲染行 → 溢出那行
    // 离开/回到窗口，滚动条跟着消失/重现，同一帧内反复触发（浏览器报
    // "ResizeObserver loop completed with undelivered notifications"）。从末格回收误差，
    // 保证整数行宽严格 ≤ 容器宽，横向滚动条无出现的可能。
    const widths = row.map((r) => Math.max(1, Math.round(h * r.ratio)));
    let excess = widths.reduce((sum, w) => sum + w, 0) - (width - (row.length - 1) * gap);
    for (let i = widths.length - 1; i >= 0 && excess > 0; i--) {
      const cut = Math.min(Math.max(widths[i] - 1, 0), Math.ceil(excess));
      widths[i] -= cut;
      excess -= cut;
    }
    // 选中描边不参与盒模型，卡片和占位块同高。
    const rowH = h + metaH;
    rows.push({
      key: row[0].id,
      cells: row.map((r, i) => ({ id: r.id, width: widths[i], height: h, star: r.star, resourceKind: r.resourceKind, durationMs: r.durationMs })),
      y,
      height: rowH,
      startIdx: row[0].idx,
      endIdx: row[row.length - 1].idx + 1,
    });
    y += rowH + gap;
    row = [];
    ratiosSum = 0;
  };

  for (let idx = 0; idx < sk.length; idx++) {
    const s = sk[idx];
    const ratio = s.width > 0 && s.height > 0 ? s.width / s.height : 1;
    if (row.length > 0 && (ratiosSum + ratio) * targetH + row.length * gap > width) {
      const before = (width - (row.length - 1) * gap) / ratiosSum;
      const after = (width - row.length * gap) / (ratiosSum + ratio);
      if (before <= targetH * 1.25 || after < targetH * 0.75) flush(false);
    }
    row.push({ idx, id: s.id, ratio, star: s.star, resourceKind: s.resourceKind, durationMs: s.durationMs });
    ratiosSum += ratio;
  }
  flush(true);
  return rows;
}
