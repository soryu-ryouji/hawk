import { computed, nextTick, watch, type Ref } from 'vue';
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

  // 只在网格存活期间记忆普通浏览位置。重新上锁会卸载网格，搜索和筛选不会覆盖记录。
  const positions = new Map<string, { key: string; offset: number }>();
  const scope = computed(() => {
    const { keywords, orderBy, order } = store.query;
    if (keywords.length || store.ranked || store.activeFilterCount) return null;
    return JSON.stringify([store.view, orderBy, order]);
  });

  // 先对齐虚拟窗口，避免先请求第一页。新高度写入 DOM 后再移动实际滚动条。
  function align(next: LayoutRow[], y: number) {
    const last = next[next.length - 1];
    const target = Math.max(0, Math.min(y, last.y + last.height - height.value));
    top.value = target;
    void nextTick(() => {
      if (rows.value === next && top.value === target) scrollTo(target);
    });
  }

  watch([rows, scope, () => store.sessionId], ([next, current, session], [prev, previous, oldSession]) => {
    const y = grid.value?.scrollTop ?? 0;
    const changed = current !== previous || session !== oldSession;
    if (session !== oldSession) positions.clear();
    else if (previous && prev.length && (changed || !next.length)) {
      if (y <= 0) positions.delete(previous);
      else {
        const row = prev[firstRowAt(prev, y)];
        positions.set(previous, { key: row.cells[0].id, offset: y - row.y });
      }
    }

    if (!next.length) {
      scrollTo(0);
      return;
    }
    if (changed || !prev.length) {
      const saved = current && positions.get(current);
      const row = saved && rowAtIndex(next, store.indexOfKey(saved.key));
      align(next, row && saved ? row.y + saved.offset : 0);
      return;
    }

    // 当前视图重排时优先锚定可见选中项，扫描插入新素材时按位置键寻找原行。
    if (y <= 0) return;
    const first = firstRowAt(prev, y);
    let anchor = prev[first];
    let key = anchor.cells[0].id;
    const active = store.activeKey;
    if (active) {
      for (let i = first; i < prev.length && prev[i].y < y + height.value; i++) {
        if (prev[i].cells.some((cell) => cell.id === active)) {
          anchor = prev[i];
          key = active;
          break;
        }
      }
    }
    const updated = rowAtIndex(next, store.indexOfKey(key));
    if (updated && updated.y !== anchor.y) align(next, y + updated.y - anchor.y);
  });

  return { navigate, reveal };
}
