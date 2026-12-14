// 记录用户希望的栏宽。窗口变小时按可用空间收窄，重新放大时恢复偏好。
import { computed, ref } from 'vue';
import { useEventListener, useWindowSize } from '@vueuse/core';
import { loadJSON, saveJSON, STORAGE_KEYS } from '@/shared/lib/persist';

const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 480;
const INSPECTOR_MIN = 240;
const INSPECTOR_MAX = 560;
const CONTENT_MIN = 500;

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Math.round(v)));
}

type Side = 'left' | 'right';

export function usePanelResize(showInspector: () => boolean) {
  const saved = loadJSON<{ sidebar?: number; inspector?: number }>(STORAGE_KEYS.panelWidths, {});
  const left = ref(clamp(typeof saved?.sidebar === 'number' ? saved.sidebar : 220, SIDEBAR_MIN, SIDEBAR_MAX));
  const right = ref(clamp(typeof saved?.inspector === 'number' ? saved.inspector : 280, INSPECTOR_MIN, INSPECTOR_MAX));
  const dragSide = ref<Side | null>(null);
  const { width } = useWindowSize();
  const available = computed(() => width.value - CONTENT_MIN);
  const sidebarWidth = computed(() => clamp(left.value, SIDEBAR_MIN, available.value - (showInspector() ? INSPECTOR_MIN : 0)));
  const inspectorWidth = computed(() => (showInspector() ? clamp(right.value, INSPECTOR_MIN, available.value - sidebarWidth.value) : 0));

  function save() {
    saveJSON(STORAGE_KEYS.panelWidths, { sidebar: left.value, inspector: right.value });
  }
  function resetWidth(side: Side) {
    if (side === 'left') left.value = 220;
    else right.value = 280;
    save();
  }

  let startX = 0;
  let startWidth = 0;
  function startResize(side: Side, e: PointerEvent) {
    if (e.button !== 0 || dragSide.value) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    startX = e.clientX;
    startWidth = side === 'left' ? sidebarWidth.value : inspectorWidth.value;
    dragSide.value = side;
  }
  function onResizeMove(e: PointerEvent) {
    if (!(e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) return;
    const dx = e.clientX - startX;
    if (dragSide.value === 'left') {
      left.value = clamp(startWidth + dx, SIDEBAR_MIN, Math.min(SIDEBAR_MAX, available.value - inspectorWidth.value));
    } else if (dragSide.value === 'right') {
      right.value = clamp(startWidth - dx, INSPECTOR_MIN, Math.min(INSPECTOR_MAX, available.value - sidebarWidth.value));
    }
  }
  function stopResize() {
    if (!dragSide.value) return;
    dragSide.value = null;
    save();
  }
  useEventListener(window, 'blur', stopResize);

  return { sidebarWidth, inspectorWidth, dragSide, startResize, onResizeMove, stopResize, resetWidth };
}
