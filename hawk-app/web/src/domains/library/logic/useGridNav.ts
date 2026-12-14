import { nextTick, watch, type Ref } from 'vue';
import { itemKey } from './viewLogic';
import { useLibraryStore } from '../store';
import { firstRowAt, GRID_GAP, type LayoutRow } from './layout';

function rowAtIndex(rows: LayoutRow[], index: number) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].endIdx <= index) lo = mid + 1;
    else hi = mid;
  }
  return index < 0 ? undefined : rows[lo];
}

// 仅访问当前行和相邻行。左右跨行连续，上下按视觉中心取最近项。
export function moveGridSelection(rows: LayoutRow[], current: number, dx: number, dy: number, top: number) {
  const row = rowAtIndex(rows, current);
  if (!row) return rows[firstRowAt(rows, top)]?.startIdx;
  if (dx) return current + dx;
  const target = rowAtIndex(rows, dy < 0 ? row.startIdx - 1 : row.endIdx);
  if (!target) return;
  let x = 0;
  const col = current - row.startIdx;
  for (let i = 0; i < col; i++) x += row.cells[i].width + GRID_GAP;
  x += row.cells[col].width / 2;
  let nearest = 0;
  let distance = Infinity;
  let left = 0;
  for (const [i, cell] of target.cells.entries()) {
    const delta = Math.abs(left + cell.width / 2 - x);
    if (delta < distance) {
      nearest = i;
      distance = delta;
    }
    left += cell.width + GRID_GAP;
  }
  return target.startIdx + nearest;
}

export function useGridNav(grid: Ref<HTMLElement | null>, rows: Ref<LayoutRow[]>, top: Ref<number>, height: Ref<number>) {
  const store = useLibraryStore();

  function scrollTo(y: number) {
    if (!grid.value) return;
    grid.value.scrollTop = y;
    top.value = grid.value.scrollTop;
  }

  // 只移动刚好能露出目标行的距离。方向键、预览均不依赖 DOM 挂载或详情返回。
  function reveal(index: number) {
    const row = rowAtIndex(rows.value, index);
    const y = grid.value?.scrollTop ?? 0;
    if (!row) return;
    if (row.y < y || row.height >= height.value) scrollTo(row.y);
    else if (row.y + row.height > y + height.value) scrollTo(row.y + row.height - height.value);
  }

  function navigate(dx: number, dy: number, extend: boolean) {
    const next = moveGridSelection(rows.value, store.indexOfKey(store.activeKey), dx, dy, top.value);
    if (next === undefined) return;
    const item = store.skeleton[next];
    if (!item) return;
    store.select(itemKey(item.id, item.path), extend ? 'range' : undefined);
    reveal(next);
  }

  // 分隔条、窗口或缩略图尺寸变化时，保持当前可见选中项（否则为首行）的纵向位置。
  watch(rows, (next, prev) => {
    if (!next.length) {
      scrollTo(0);
      return;
    }
    const y = grid.value?.scrollTop ?? 0;
    if (!prev.length || y <= 0) return;
    const selected = store.indexOfKey(store.activeKey);
    const row = rowAtIndex(prev, selected);
    const useSelected = row && row.y + row.height > y && row.y < y + height.value;
    const anchor = useSelected ? row : prev[firstRowAt(prev, y)];
    const index = useSelected ? selected : anchor.startIdx;
    const updated = rowAtIndex(next, index);
    if (!updated || updated.y === anchor.y || updated.cells[index - updated.startIdx].id !== anchor.cells[index - anchor.startIdx].id) return;
    top.value = Math.max(0, y + updated.y - anchor.y);
    // 等待虚拟容器写入新总高度，避免被旧 scrollHeight 截断。
    void nextTick(() => scrollTo(top.value));
  });

  return { navigate, reveal };
}
