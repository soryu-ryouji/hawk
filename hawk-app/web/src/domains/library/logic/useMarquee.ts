import { computed, shallowRef, watch, type Ref } from 'vue';
import { useEventListener, useRafFn } from '@vueuse/core';
import { useLibraryStore } from '../store';
import { firstRowAt, GRID_GAP, type LayoutRow } from './layout';

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

// 命中使用内容区坐标，跨过已卸载的虚拟行时仍能选中。边缘相接不计入。
export function itemsInRect(rows: LayoutRow[], rect: Rect) {
  const keys: string[] = [];
  for (let i = firstRowAt(rows, rect.top); i < rows.length && rows[i].y < rect.bottom; i++) {
    const row = rows[i];
    if (row.y + row.height <= rect.top) continue;
    let x = 0;
    for (const cell of row.cells) {
      if (x >= rect.right) break;
      if (x + cell.width > rect.left) keys.push(cell.id);
      x += cell.width + GRID_GAP;
    }
  }
  return keys;
}

export function useMarquee(grid: Ref<HTMLElement | null>, content: Ref<HTMLElement | null>, rows: Ref<LayoutRow[]>) {
  const store = useLibraryStore();
  const start = shallowRef<{ x: number; y: number; event: PointerEvent }>();
  const selecting = computed(() => !!start.value);
  const rect = shallowRef<Rect>();
  let pointer: PointerEvent;

  // 只在网格预览命中，松手一次性提交。检查器、共有标签查询不随每帧重建。
  const highlighted = computed(() => {
    if (!start.value || !rect.value) return store.selectionSet;
    const e = start.value.event;
    const toggle = e.ctrlKey || e.metaKey;
    const keys = new Set(toggle || e.shiftKey ? store.selection : []);
    for (const key of itemsInRect(rows.value, rect.value)) {
      if (toggle && keys.has(key)) keys.delete(key);
      else keys.add(key);
    }
    return keys;
  });

  function update() {
    if (!start.value || !content.value) return;
    const { x, y, event } = start.value;
    if (!rect.value && Math.hypot(pointer.clientX - event.clientX, pointer.clientY - event.clientY) < 4) return;
    const box = content.value.getBoundingClientRect();
    const endX = Math.max(0, Math.min(box.width, pointer.clientX - box.left));
    const endY = Math.max(0, Math.min(box.height, pointer.clientY - box.top));
    const left = Math.min(x, endX);
    const right = Math.max(x, endX);
    const top = Math.min(y, endY);
    const bottom = Math.max(y, endY);
    const prev = rect.value;
    if (!prev || left !== prev.left || right !== prev.right || top !== prev.top || bottom !== prev.bottom) {
      rect.value = { left, right, top, bottom };
    }
  }

  const { resume, pause } = useRafFn(
    ({ delta }) => {
      const el = grid.value;
      if (!el || !start.value) return;
      const bounds = el.getBoundingClientRect();
      // 贴近边缘时加速，时间按帧间隔换算，鼠标停住也能继续跨屏框选。
      const speed = Math.min(0, pointer.clientY - bounds.top - 36) + Math.max(0, pointer.clientY - bounds.bottom + 36);
      if (speed && rect.value) el.scrollTop += Math.max(-1, Math.min(1, speed / 36)) * Math.min(delta, 32);
      update();
    },
    { immediate: false },
  );

  function cancelMarquee() {
    if (!start.value) return;
    const id = start.value.event.pointerId;
    start.value = undefined;
    rect.value = undefined;
    pause();
    if (grid.value?.hasPointerCapture(id)) grid.value.releasePointerCapture(id);
  }

  useEventListener(grid, 'pointerdown', (e) => {
    const el = grid.value;
    if (!el || !content.value || start.value || e.pointerType !== 'mouse' || e.button !== 0) return;
    if (!(e.target instanceof Element) || e.target.closest('[data-item-id]')) return;
    if (e.clientX >= el.getBoundingClientRect().left + el.clientWidth) return;
    const box = content.value.getBoundingClientRect();
    start.value = {
      x: Math.max(0, Math.min(box.width, e.clientX - box.left)),
      y: Math.max(0, Math.min(box.height, e.clientY - box.top)),
      event: e,
    };
    el.setPointerCapture(e.pointerId);
  });
  useEventListener(grid, 'pointermove', (e) => {
    if (start.value?.event.pointerId !== e.pointerId) return;
    pointer = e;
    resume();
  });
  useEventListener(grid, 'pointerup', (e) => {
    if (start.value?.event.pointerId !== e.pointerId) return;
    pointer = e;
    update();
    if (rect.value) store.replaceSelection([...highlighted.value]);
    else if (!e.shiftKey && !e.ctrlKey && !e.metaKey) store.clearSelection();
    cancelMarquee();
  });
  useEventListener(grid, ['pointercancel', 'lostpointercapture'], (e) => {
    if (start.value?.event.pointerId === e.pointerId) cancelMarquee();
  });
  useEventListener(window, 'blur', cancelMarquee);
  watch(rows, cancelMarquee);

  return { rect, highlighted, selecting, cancelMarquee };
}
