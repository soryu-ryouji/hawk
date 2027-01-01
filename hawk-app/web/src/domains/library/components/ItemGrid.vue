<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useDevicePixelRatio, useIntervalFn, useResizeObserver } from '@vueuse/core';
import { THUMB_SIZE_STEP, useLibraryStore } from '../store';
import { usePluginStore } from '@/shared/lib/plugins';
import { addCategoryToSelected, addTagToSelected, moveSelectedToFolder, restoreSelected, trashSelected } from '../actions';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { usePreviewStore } from '@/domains/preview';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { useGridNav } from '../logic/useGridNav';
import { useMarquee } from '../logic/useMarquee';
import { showInFileManagerLabel, hasShell, shell } from '@/shared/lib/platform';
import type { CardItem } from '@/shared/types';
import ItemCard from './ItemCard.vue';
import LibraryEmpty from './LibraryEmpty.vue';
import LockScreen from './LockScreen.vue';
import SuggestionDialog from './SuggestionDialog.vue';
import PromptDialog from '@/shared/ui/PromptDialog.vue';
import { isRotatableImage } from '@/shared/lib/imageEdit';
import { saveItemToDisk } from '@/shared/lib/saveItem';
import { useConnectionLabel, ipcMessage } from '@/shared/connection';
import { itemKey, selectionUniqueIds } from '../logic/viewLogic';
import { useLayout } from '@/shared/composables/useLayout';
import { firstRowAt, GRID_GAP, layoutRows, type LayoutRow } from '../logic/layout';
import { FolderPickerDialog, CategoryPickerDialog } from '@/domains/taxonomy';

const store = useLibraryStore();
const plugins = usePluginStore();
onMounted(() => void plugins.refresh());
watch(
  () => store.role,
  () => void plugins.refresh(true),
);
useIntervalFn(() => {
  if (hasShell && store.role === 'editor' && document.visibilityState === 'visible') void plugins.refresh();
}, 6000);
const taxonomy = useTaxonomyStore();
const preview = usePreviewStore();
const menu = useContextMenu();
const { narrow } = useLayout();
const { isLan } = useConnectionLabel();

const showTagDialog = ref(false);
const showFolderDialog = ref(false);
const showCategoryDialog = ref(false);

// ---------- 齐行布局（justified layout）+ 虚拟渲染 ----------
// Eagle 式：骨架（全量 id/宽/高）一次性算出完整布局，滚动条总高即时确定、可自由拖动；
// 卡片先用骨架显示文件名、评分和缩略图，详情请求与取图并行。

/** 视口外行缓存：上下各多渲染的行数，吸收快速滚动的渲染延迟 */
const OVERSCAN_ROWS = 4;
const PRELOAD_PX = 200;

const { pixelRatio } = useDevicePixelRatio();
const gridRef = ref<HTMLElement | null>(null);
const contentRef = ref<HTMLElement | null>(null);
const containerWidth = ref(0);
const viewportHeight = ref(0);
const verticalPadding = ref(0);
const scrollTop = ref(0);

useResizeObserver(gridRef, (entries) => {
  // 取最后一个 entry；非正值忽略（首帧可能在布局就绪前触发返回 0，
  // 写入会把 containerWidth 卡死在 0：容器尺寸不再变化时 RO 不会重发，网格永久空白）
  const entry = entries[entries.length - 1];
  if (entry.contentRect.width > 0) {
    containerWidth.value = entry.contentRect.width;
  }
  if (entry.contentRect.height > 0) {
    viewportHeight.value = entry.contentRect.height;
    verticalPadding.value = entry.contentRect.top;
  }
});

/** 主动测量内容区尺寸（clientWidth 含 padding，需扣除；与 RO 的 contentRect 同口径） */
function measureGrid() {
  const el = gridRef.value;
  if (!el) {
    return;
  }
  const style = getComputedStyle(el);
  const w = el.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
  const padding = Number.parseFloat(style.paddingTop) || 0;
  const h = el.clientHeight - padding - (Number.parseFloat(style.paddingBottom) || 0);
  if (w > 0) {
    containerWidth.value = w;
  }
  if (h > 0) {
    viewportHeight.value = h;
    verticalPadding.value = padding;
  }
}

onMounted(() => {
  void nextTick(measureGrid);
});

// 自愈兑底：骨架到达/变化时若尺寸仍缺失（RO 首帧 0 值且容器尺寸未再变），就地重测。
// 骨架经网络返回时布局必然已就绪，此次测量可靠
watch(
  () => store.gridCells,
  () => {
    if (containerWidth.value <= 0 || viewportHeight.value <= 0) {
      measureGrid();
    }
  },
);

function onScroll() {
  scrollTop.value = gridRef.value?.scrollTop ?? 0;
}

function onWheel(e: WheelEvent) {
  if (!e.altKey || e.ctrlKey || !e.deltaY || narrow.value) return;
  e.preventDefault();
  store.setUserThumbSize(store.thumbSize - Math.sign(e.deltaY) * THUMB_SIZE_STEP);
}

// 评分和详情更新不改变网格位置或尺寸。
const layout = computed<LayoutRow[]>(() =>
  containerWidth.value > 0 ? layoutRows(store.gridCells, containerWidth.value, store.thumbSize, { square: store.squareGrid }) : [],
);
const { navigate, reveal } = useGridNav(gridRef, layout, scrollTop, viewportHeight);
const { rect, highlighted, selecting, cancelMarquee } = useMarquee(gridRef, contentRef, layout);
function openMoveDialog() {
  if (!store.editLocked && !store.isTrash && store.selection.length) showFolderDialog.value = true;
}

defineExpose({ navigate, selecting, cancelMarquee, openMoveDialog });

watch(
  () => preview.previewId,
  (key) => {
    if (key) reveal(store.indexOfKey(key));
    else lastTap = { key: null, time: 0 };
  },
);

/** 滚动条总高：布局完成即确定，不随滚动变化 */
const totalHeight = computed(() => {
  const rows = layout.value;
  return rows.length > 0 ? rows[rows.length - 1].y + rows[rows.length - 1].height : 0;
});

// 直接复用虚拟行坐标。只有跨过某一行边界才会重新分配取图优先级。
function rowsInViewport(margin: number) {
  return computed<[number, number]>((previous) => {
    const rows = layout.value;
    if (!rows.length) return [0, -1];
    // 网格上下等距留白，滚动时留白区域也能显示图片。
    const extra = verticalPadding.value + margin;
    const first = firstRowAt(rows, scrollTop.value - extra);
    const bottom = scrollTop.value + viewportHeight.value + extra;
    let end = first;
    while (end + 1 < rows.length && rows[end + 1].y < bottom) end++;
    return previous && previous[0] === first && previous[1] === end ? previous : [first, end];
  });
}
const visibleRange = rowsInViewport(0);
const warmRange = rowsInViewport(PRELOAD_PX);

const renderRange = computed<[number, number]>((previous) => {
  const [first, end] = visibleRange.value;
  const a = Math.max(0, first - OVERSCAN_ROWS);
  const b = Math.min(layout.value.length - 1, end + OVERSCAN_ROWS);
  return previous && previous[0] === a && previous[1] === b ? previous : [a, b];
});

const renderedRows = computed(() => {
  const [a, b] = renderRange.value;
  const [first, end] = visibleRange.value;
  const [warmFirst, warmEnd] = warmRange.value;
  return layout.value.slice(a, b + 1).map((row, i) => {
    const index = a + i;
    const priority = index >= first && index <= end ? 'normal' : index >= warmFirst && index <= warmEnd ? 'low' : null;
    return { ...row, priority } as const;
  });
});

// 仅窗口或布局变化时请求详情。避免响应写入缓存时再次请求尚未返回的重叠区间。
watch([renderRange, layout], ([[a, b], rows]) => {
  if (a <= b) void store.ensureWindow(rows[a].startIdx, rows[b].endIdx);
});

// 混合设备（触控笔记本、iPad 接触控板）按实际输入分流：记录卡片上最近一次 pointerdown 的指针类型。
// 触屏/笔：
//   narrow（竖屏，无检查器）——单击直接开预览，同时选中（旋转到横屏时右栏即显示其属性）；
//   wide（横屏，检查器可见）——单击选中看右栏属性，双击打开预览。iOS 禁用双击缩放后不保证触发
//   dblclick，双击按「同一张卡片 300ms 内两次点按」自行判定，点不同卡片重置计时。
// 鼠标任何布局：单击选择/多选、双击打开（ItemCard @dblclick）。
let lastPointerType = 'mouse';
const DOUBLE_TAP_MS = 300;
let lastTap: { key: string | null; time: number } = { key: null, time: 0 };

function onCardPointerDown(e: PointerEvent) {
  lastPointerType = e.pointerType;
}

function onSelect(item: CardItem, e: MouseEvent) {
  const key = itemKey(item.id, item.path);
  if (lastPointerType !== 'mouse') {
    store.select(key);
    if (narrow.value) {
      preview.openPreview(key);
      return;
    }
    const now = Date.now();
    if (lastTap.key === key && now - lastTap.time < DOUBLE_TAP_MS) {
      lastTap = { key: null, time: 0 };
      preview.openPreview(key);
      return;
    }
    lastTap = { key, time: now };
    return;
  }
  const mod = e.shiftKey ? 'range' : e.metaKey || e.ctrlKey ? 'toggle' : undefined;
  store.select(key, mod);
}

const review = ref<{ plugin: string; command: string; title: string; keys: string[] }>();
async function runPlugin(plugin: string, command: string, reviewTitle?: string) {
  const ids = selectionUniqueIds(store.selection);
  if (!ids.length || ids.length > 50) {
    store.showToast('请选中 1 到 50 张素材');
    return;
  }
  if (reviewTitle) {
    review.value = { plugin, command, title: reviewTitle, keys: [...store.selection] };
    return;
  }
  const session = store.sessionId;
  try {
    const result = await shell.runPlugin({ plugin, command, ids });
    if (session !== store.sessionId) return;
    const text = typeof result === 'string' ? result : JSON.stringify(result ?? '命令已执行');
    store.showToast(text.length > 120 ? text.slice(0, 120) + '…' : text);
    if (store.selection.length > 1) store.refreshSelectionAggregate();
    taxonomy.refreshTaxonomySoon();
  } catch (e) {
    if (session === store.sessionId) store.showToast(e instanceof Error ? e.message : '执行失败');
  }
}

function onMenu(item: CardItem, e: MouseEvent) {
  // 右键未选中项时先选中它
  const key = itemKey(item.id, item.path);
  if (!store.selectionSet.has(key)) {
    store.select(key);
  }

  const isImage = item.resource_kind === 'image';
  const noun = item.resource_kind === 'video' ? '视频' : isImage ? '图片' : '文件';

  /** Web 直接下载，远程 Electron 流式另存为；结果/失败反馈见 saveItem.ts 与 toast。 */
  function saveItem() {
    saveItemToDisk(item)
      .then((r) => {
        if (r === 'requested') store.showToast(`已请求下载${noun}`);
        if (r === 'saved') {
          store.showToast(`已保存${noun}`);
        }
      })
      .catch(() => store.showToast(`保存${noun}失败`));
  }

  // 保存是读操作，viewer/importer 同样可用；编辑类入口仍由 editLocked 隐藏
  const readItems = [...(!hasShell || isLan.value ? [{ label: hasShell ? '另存为…' : `保存${noun}`, action: saveItem }] : [])];
  const items = store.isTrash
    ? [...readItems, ...(!store.editLocked ? [{ label: '恢复', action: () => void restoreSelected() }] : [])]
    : [
        ...readItems,
        ...(isImage && plugins.aiAvailable ? [{ label: '查找相似图片', action: () => void store.searchRanked({ id: item.id }, '相似 · ' + item.name) }] : []),
        ...(!store.editLocked
          ? [
              ...(isImage
                ? plugins.snapshot.list.flatMap((p) =>
                    p.enabled && p.commands
                      ? p.commands
                          .filter((c) => c.scope === 'selection' || c.scope === 'suggest')
                          .map((c) => ({
                            label: p.name + ' · ' + c.title,
                            action: () => void runPlugin(p.id, c.id, c.scope === 'suggest' ? p.name + ' · ' + c.title : undefined),
                          }))
                      : [],
                  )
                : []),
              { label: '添加标签…', action: () => (showTagDialog.value = true) },
              { label: '添加到分类…', action: () => (showCategoryDialog.value = true) },
              { label: '移动到文件夹…', title: '移动到文件夹（M）', action: openMoveDialog },
              // 编辑仅支持 canvas 可重编码的格式(见 imageEdit.ts 白名单),其余不出现该入口
              ...(isImage && isRotatableImage(item.ext) ? [{ label: '编辑图片…', action: () => preview.openEditor(item) }] : []),
              // 远程路径不属于本机文件系统，不能定位；由上面的「另存为」代替。
              ...(hasShell && !isLan.value ? [{ label: showInFileManagerLabel, action: () => void shell.showInFinder(item.path) }] : []),
              { separator: true, label: '' },
              { label: '移入回收站', danger: true, action: () => void trashSelected() },
            ]
          : []),
      ];

  if (items.length > 0) {
    menu.open(items, e);
    if (hasShell && isLan.value && !store.isTrash && store.selection.length === 1) {
      const opened = menu.state.openedAt;
      const session = store.sessionId;
      const target = { id: item.id, path: item.path };
      void shell
        .remoteCache({ action: 'status', ...target })
        .then(({ enabled, pinned }) => {
          if (!menu.state.visible || menu.state.openedAt !== opened || session !== store.sessionId || (!enabled && !pinned)) return;
          const action = async () => {
            if (session !== store.sessionId) return;
            try {
              if (!pinned) store.showToast('正在保存原文件…');
              await shell.remoteCache({ action: pinned ? 'unpin' : 'pin', ...target });
              if (session === store.sessionId) store.showToast(pinned ? '已取消始终保留' : '原文件已保留在此设备');
            } catch (error) {
              if (session === store.sessionId) store.showToast(ipcMessage(error));
            }
          };
          items.splice(1, 0, { label: pinned ? '取消始终保留' : '始终保留在此设备', action });
          menu.setItems([...items]);
        })
        .catch(() => {
          /* 无法读取缓存状态时，保留原菜单。 */
        });
    }
  }
}
</script>

<template>
  <div ref="gridRef" class="grid-scroll" :aria-busy="store.loading || store.windowLoading" @scroll.passive="onScroll" @wheel="onWheel">
    <!-- 锁定视图占位：优先于空态与网格（骨架已被清空），密码正确后替换为实际内容 -->
    <LockScreen v-if="store.lockedView" />
    <LibraryEmpty v-else-if="store.loading || !store.total" />

    <div v-if="totalHeight > 0" ref="contentRef" class="grid" :class="{ selecting }" :style="{ height: `${totalHeight}px`, '--grid-gap': `${GRID_GAP}px` }">
      <div v-for="row in renderedRows" :key="row.key" class="row" :style="{ transform: `translateY(${row.y}px)` }">
        <ItemCard
          v-for="(cell, i) in row.cells"
          :key="cell.id"
          :item="store.details.get(cell.id) ?? store.skeleton[row.startIdx + i]"
          :data-item-id="cell.id"
          :selected="highlighted.has(cell.id)"
          :width="cell.width"
          :height="cell.height"
          :pixel-ratio="pixelRatio"
          :priority="row.priority"
          @select="onSelect"
          @pointerdown="onCardPointerDown"
          @open="(item) => preview.openPreview(itemKey(item.id, item.path))"
          @menu="onMenu"
        />
      </div>
      <div
        v-if="rect"
        class="marquee"
        :style="{
          left: rect.left + 'px',
          top: rect.top + 'px',
          width: rect.right - rect.left + 'px',
          height: rect.bottom - rect.top + 'px',
        }"
      />
    </div>

    <SuggestionDialog v-if="review" v-bind="review" @close="review = undefined" />
    <PromptDialog
      v-if="showTagDialog"
      title="添加标签"
      placeholder="标签名称"
      :suggestions="taxonomy.tagList.map((t) => t.name)"
      @confirm="
        addTagToSelected($event);
        showTagDialog = false;
      "
      @cancel="showTagDialog = false"
    />
    <CategoryPickerDialog
      v-if="showCategoryDialog"
      title="添加到分类"
      @confirm="
        addCategoryToSelected($event);
        showCategoryDialog = false;
      "
      @cancel="showCategoryDialog = false"
    />
    <FolderPickerDialog
      v-if="showFolderDialog"
      title="移动到文件夹"
      :count="store.selection.length"
      @confirm="
        moveSelectedToFolder($event);
        showFolderDialog = false;
      "
      @cancel="showFolderDialog = false"
    />
  </div>
</template>

<style scoped>
.grid-scroll {
  position: relative;
  /* 网格只纵向滚动：overflow-y:auto 会让 overflow-x 计算成 auto，内容横向溢出 1px 就冒出
     横向滚动条；滚动条占高 → ResizeObserver 报视口变矮 → 虚拟渲染换行 → 滚动条消失/重现，
     同一帧内反复触发（浏览器报 "ResizeObserver loop completed with undelivered notifications"）。
     行宽已由 layoutRows 保证 ≤ 容器宽，这里把「只纵向滚动」固化为容器不变量 */
  overflow-x: hidden;
  overflow-y: auto;
  /* 恒定预留滚动条槽位：素材数量跨过视口高度时列宽不再跳变（否则 8px 宽度差会重排卡片） */
  scrollbar-gutter: stable;
  overflow-anchor: none;
  background: var(--bg-0);
  padding: 8px 10px 16px 16px;
}

/* 总高由内联 style 决定；行绝对定位 + translateY，离屏行不渲染 */
.grid {
  position: relative;
}

.row {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  display: flex;
  gap: var(--grid-gap, 10px);
}

.selecting {
  cursor: crosshair;
}

.marquee {
  position: absolute;
  pointer-events: none;
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}
</style>
