<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import Icon from '@/shared/ui/Icon.vue';
import { useWindowSize } from '@vueuse/core';
import { api } from '@/shared/api/endpoints';
import { canCopyImageToClipboard, copyImageToClipboard } from '@/shared/lib/clipboard';
import { useLibraryStore } from '@/domains/library';
import { usePreviewStore } from '@/domains/preview';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { useLayout } from '@/shared/composables/useLayout';
import { useZoomPan } from '../logic/useZoomPan';
import { splitKey } from '@/domains/library';
import { isRotatableImage } from '@/shared/lib/imageEdit';
import { saveItemToDisk } from '@/shared/lib/saveItem';
import { showInFileManagerLabel, hasShell, shell } from '@/shared/lib/platform';
import { useConnectionLabel } from '@/shared/connection';
import type { Item } from '@/shared/types';
import VideoPreview from './VideoPreview.vue';

const props = defineProps<{ item: Item | null }>();
const emit = defineEmits<{ close: []; navigate: [step: 1 | -1] }>();

const store = useLibraryStore();
const preview = usePreviewStore();
const menu = useContextMenu();
const { narrow, touch } = useLayout();
const { isLan } = useConnectionLabel();
const PREVIEW_FOOTER_HEIGHT = 56;

// 始终按目标 key 显示原文件，避免慢网络下旧详情与新序号错位。
const loading = ref(true);
const failed = ref(false);
const current = computed(() => preview.previewId ?? '');
const slots = computed(() => [preview.previewNavId(-1), current.value, preview.previewNavId(1)]);

function slotItem(key: string, index: number) {
  if (index === 1 && props.item) return props.item;
  return store.details.get(key) ?? store.skeleton[preview.previewIndex + index - 1] ?? null;
}

function slotKind(key: string, index: number) {
  return slotItem(key, index)?.resource_kind;
}

function slotName(key: string, index: number): string {
  const item = slotItem(key, index);
  return item && 'name' in item ? item.name : '';
}

const currentKind = computed(() => (current.value ? slotKind(current.value, 1) : undefined));

// 右上角关闭 ×：仅「触屏且窄屏」（手机）隐藏——下拉关闭替代；触屏宽屏（iPad 横屏/触屏笔记本）
// 鼠标没有下拉手势，且 touch 判定含 maxTouchPoints>0，混合设备不能没有关闭按钮。
// 设置面板「预览模式隐藏关闭按钮」开启时全端隐藏（Esc/双击/触屏下拉仍可关闭）。
// 视频不挂载图片手势层，因此即使触屏窄屏/隐藏图片关闭按钮，也保留原生播放页的系统外关闭入口。
const showClose = computed(() => currentKind.value === 'video' || ((!touch.value || !narrow.value) && !preview.hidePreviewClose));

// 视口宽度（响应式）：carousel 轨道基准偏移 -100vw 依赖它；直接读 window.innerWidth 非响应式，
// 拖动窗口尺寸时图片 100vw 已变而 transform 仍是旧值，当前帧会漂移不居中
const { width: viewportW } = useWindowSize();

// 底部中间序号：当前项在视图中的位置 / 视图总条目数（Eagle 式）
const indexText = computed(() => {
  const i = preview.previewIndex;
  return i >= 0 ? `${i + 1} / ${store.total}` : '';
});

function onLoad(e: Event) {
  if ((e.target as HTMLImageElement).dataset.key !== current.value) return;
  loading.value = false;
  failed.value = e.type === 'error';
}

function onVideoState(key: string, state: 'ready' | 'error') {
  if (key !== current.value) return;
  loading.value = false;
  failed.value = state === 'error';
}

function toggleMaximized() {
  void shell.toggleMaximizeWindow();
}

/** 复制图片本体到剪贴板（右键菜单与 Ctrl/Cmd+C 共用，实现见 clipboard.ts） */
async function copyImage(item: Item) {
  try {
    await copyImageToClipboard(item);
    store.showToast('已复制图片');
  } catch (e) {
    store.showToast(`复制图片失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

// 右键/长按菜单：保存原文件 / 本机文件系统动作 / 图片专用复制与编辑 / 删除。
// 浏览器（无 hawkShell）隐藏系统相关项；只读查看（viewer）隐藏全部写操作，无可用项时不弹菜单。
function onMenu(e: MouseEvent) {
  const item = props.item;
  if (!item) return;
  const isImage = item.resource_kind === 'image';
  const noun = item.resource_kind === 'video' ? '视频' : isImage ? '图片' : '文件';
  const items = [
    // Web 直接下载；远程 Electron 流式另存为。本机 Electron 使用文件管理器定位原文件。
    // 读操作，viewer 只读也可用——移动端预览层是保存原文件的主入口
    ...(!hasShell || isLan.value
      ? [
          {
            label: hasShell ? '另存为…' : `保存${noun}`,
            action: () =>
              void saveItemToDisk(item)
                .then((r) => {
                  if (r === 'saved') {
                    store.showToast(`已保存${noun}`);
                  }
                })
                .catch(() => store.showToast(`保存${noun}失败`)),
          },
        ]
      : []),
    ...(hasShell && !isLan.value
      ? [
          { label: showInFileManagerLabel, action: () => void shell.showInFinder(item.path) },
          { label: '复制文件路径', action: () => void shell.copyPath(item.path) },
        ]
      : []),
    // 复制图片仅环境支持剪贴板写入时出现（局域网 HTTP 下无 navigator.clipboard，入口直接隐藏）
    ...(isImage && canCopyImageToClipboard() ? [{ label: '复制图片', action: () => void copyImage(item) }] : []),
    // 编辑仅支持 canvas 可重编码的格式(见 imageEdit.ts 白名单),其余不出现该入口;viewer 下禁用
    ...(isImage && isRotatableImage(item.ext) && !store.editLocked && !store.isTrash ? [{ label: '编辑图片…', action: () => preview.openEditor(item) }] : []),
    ...(!store.editLocked ? [{ separator: true, label: '' }] : []),
    ...(!store.editLocked ? [{ label: `${store.isTrash ? '恢复' : '删除'}${noun}`, danger: !store.isTrash, action: () => void preview.removePreview() }] : []),
  ];
  if (items.length === 0) {
    return;
  }
  menu.open(items, e);
}

// ---------- 缩放与平移 + 滑动切换 ----------
// 手势状态机（滚轮不动点缩放/双击语义/单指平移与滑动切换/双指捏合/下拉关闭/点击边距关闭）
// 在 useZoomPan composable，那里以语义矩阵为规格逐条实现；这里只保留视觉层样式与语义接线。
const gestures = useZoomPan({
  touch,
  hasNeighbor: (dir) => preview.previewNavId(dir) !== null,
  navigate: (dir) => emit('navigate', dir),
  close: () => emit('close'),
  hitImage: pointInImage,
  // 长按（触屏/笔）打开条目菜单：iOS 无原生长按菜单，移动端保存图片的入口
  onLongPress: (e) => onMenu(e),
});
const {
  scale,
  tx,
  ty,
  dragging,
  swipeAnim,
  swipeX,
  pullActive,
  pullAnim,
  pullY,
  onWheel,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onDblClick,
  onGestureClick,
} = gestures;

// 复用轨道内的同一张图，缩放前后基准尺寸和图像中心一致。
const activeImage = ref<HTMLImageElement>();
function trackImage(el: unknown) {
  if (el instanceof HTMLImageElement) activeImage.value = el;
}

const imageStyle = computed(() => ({
  transform: `translate(${tx.value}px, ${ty.value}px) scale(${scale.value})`,
}));

// carousel 轨道：三张并排（前|当前|后），基准 translateX=-100vw 使当前图居中，swipeX 为跟手偏移
// （基准取响应式 viewportW：拖动窗口时轨道随视口重算，当前帧保持居中）
const trackStyle = computed(() => ({
  transform: `translate(${swipeX.value - viewportW.value}px, ${pullActive.value || pullAnim.value ? pullY.value : 0}px)`,
}));

// 下拉跟手时背景随位移渐亮（松手回弹/滑出后恢复默认遮罩）
const overlayStyle = computed(() => {
  const style: Record<string, string> = {
    '--preview-footer-height': narrow.value ? '0px' : `${PREVIEW_FOOTER_HEIGHT}px`,
  };
  if (!pullActive.value && !pullAnim.value) {
    return style;
  }
  const dim = Math.max(0, 1 - pullY.value / 420);
  style.background = `rgba(12, 12, 14, ${(0.96 * dim).toFixed(3)})`;
  return style;
});

watch(current, () => {
  gestures.reset();
  failed.value = false;
  loading.value = true;
});
watch(
  current,
  () => {
    if (currentKind.value !== 'image') return;
    const img = activeImage.value;
    if (img?.complete) {
      failed.value = img.naturalWidth === 0;
      loading.value = false;
    }
  },
  { flush: 'post' },
);

/** 平移模式图像显示区域命中测试：媒体区扣除底部导航，图片在其中按 CSS contain 基准显示。 */
function pointInImage(px: number, py: number): boolean {
  const dimensions = props.item ?? store.skeleton[preview.previewIndex];
  const iw = Number(dimensions?.width);
  const ih = Number(dimensions?.height);
  if (!iw || !ih) {
    return true;
  }
  const stageHeight = window.innerHeight - (narrow.value ? 0 : PREVIEW_FOOTER_HEIGHT);
  const maxWidth = window.innerWidth * (narrow.value ? 1 : 0.9);
  const maxHeight = narrow.value ? stageHeight : stageHeight - window.innerHeight * 0.1;
  const fit = Math.min(maxWidth / iw, maxHeight / ih);
  const w = iw * fit * scale.value;
  const h = ih * fit * scale.value;
  const cx = window.innerWidth / 2 + tx.value;
  const cy = stageHeight / 2 + ty.value;
  return Math.abs(px - cx) <= w / 2 && Math.abs(py - cy) <= h / 2;
}
</script>

<template>
  <Teleport to="body">
    <div
      class="overlay"
      role="dialog"
      :aria-label="currentKind === 'video' ? '视频预览' : currentKind === 'image' ? '图片预览' : '素材预览'"
      :style="overlayStyle"
      @wheel.prevent="currentKind === 'image' && onWheel($event)"
      @contextmenu.prevent="onMenu"
    >
      <!--
        手势层：全屏固定、两种缩放模式共用，承接全部 pointer 手势（单指拖拽/滑动/下拉、双指捏合、点击、双击复位）。
        平移图与 carousel 轨道只是其下 pointer-events:none 的视觉层——v-if 模式切换不打断进行中的手势。
      -->
      <div
        v-if="currentKind === 'image'"
        class="gesture"
        :class="{ dragging }"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerCancel"
        @dblclick="onDblClick"
        @click="onGestureClick"
      ></div>
      <div class="swipe-track">
        <div class="track-row" :class="{ 'track-anim': swipeAnim || pullAnim }" :style="trackStyle">
          <template v-for="(key, i) in slots" :key="key ?? i">
            <VideoPreview
              v-if="key && i === 1 && slotKind(key, i) === 'video'"
              :id="splitKey(key).id"
              :path="splitKey(key).path"
              :name="slotName(key, i)"
              @state="onVideoState(key, $event)"
            />
            <img v-else-if="key && slotKind(key, i) === 'video'" class="track-img" :src="api.thumbnailUrl(splitKey(key).id, 1024)" alt="" draggable="false" />
            <img
              v-else-if="key && slotKind(key, i) === 'image'"
              :ref="i === 1 ? trackImage : undefined"
              class="track-img"
              :class="{ image: i === 1 && scale > 1 }"
              :data-key="key"
              :src="api.fileUrl(splitKey(key).id, splitKey(key).path)"
              :alt="i === 1 ? (item?.name ?? '') : ''"
              :style="i === 1 ? imageStyle : undefined"
              draggable="false"
              @load="onLoad"
              @error="onLoad"
            />
            <div v-else-if="key" class="track-img track-slot unsupported">{{ i === 1 ? '暂不支持预览此类型' : '' }}</div>
            <div v-else class="track-img track-slot" />
          </template>
        </div>
      </div>
      <div v-if="(loading || failed) && (currentKind === 'image' || currentKind === 'video')" class="load-status" role="status">
        {{
          failed
            ? currentKind === 'video'
              ? '视频加载失败，当前浏览器可能不支持此编码'
              : '原图加载失败'
            : currentKind === 'video'
              ? '正在加载视频…'
              : '正在加载原图…'
        }}
      </div>
      <div class="pager">
        <button class="page-btn" :disabled="!slots[0]" title="上一个 (←)" @click.stop="emit('navigate', -1)"><Icon name="chevronLeft" :size="17" /></button>
        <span class="page-index">{{ indexText }}</span>
        <button class="page-btn" :disabled="!slots[2]" title="下一个 (→)" @click.stop="emit('navigate', 1)"><Icon name="chevronRight" :size="17" /></button>
        <button v-if="scale > 1" class="reset" title="恢复适应窗口" @click="gestures.reset">{{ Math.round(scale * 100) }}%</button>
      </div>
      <!-- Chromium 按文档顺序叠加 app-region：拖动区必须在所有内容之后、关闭按钮之前。 -->
      <div v-if="hasShell" class="preview-drag-region" aria-hidden="true" @dblclick="toggleMaximized"></div>
      <button v-if="showClose" class="close" title="关闭 (Esc)" @click="emit('close')"><Icon name="close" :size="20" /></button>
    </div>
  </Teleport>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  background: rgb(12 12 14 / 96%);
  -webkit-app-region: no-drag;
}

.preview-drag-region {
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
  z-index: 2;
  height: 40px;
  -webkit-app-region: drag;
  user-select: none;
}

/* carousel：媒体区扣除底部导航高度，轨道和手势只覆盖媒体区，翻页条不压住内容。 */
.swipe-track {
  position: absolute;
  inset: 0 0 var(--preview-footer-height);
  pointer-events: none;
}

/* 手势层：覆盖媒体区承接 pointer 事件（命中测试与 pointer capture 始终有效）；
   位移由视觉层承载（transform 会改变元素命中区域，不能放在手势层上） */
.gesture {
  position: absolute;
  inset: 0 0 var(--preview-footer-height);
  /* 触屏手势由 pointer 事件接管（滑动切换/捏合/拖拽平移），禁止浏览器默认触摸行为 */
  touch-action: none;
  cursor: grab;
}

.gesture.dragging {
  cursor: grabbing;
}

.track-row {
  display: flex;
  align-items: center;
  height: 100%;
  will-change: transform;
}

.track-img {
  flex: none;
  width: 100vw;
  height: 100%;
  object-fit: contain;
  /* 桌面保留 90vw/90vh 观感（网格区内边距），移动端由全局规则清零占满全屏 */
  padding: 5vh 5vw;
  box-sizing: border-box;
  user-select: none;
  pointer-events: none; /* 手势统一落在轨道上 */
  touch-action: none;
}

.track-video {
  background: #000;
  pointer-events: auto;
  touch-action: auto;
}

.track-slot {
  padding: 0;
}

.track-slot.unsupported {
  display: grid;
  place-items: center;
  color: var(--fg-1);
  font-size: 14px;
}

.track-row.track-anim {
  transition: transform 0.17s ease;
}

.image {
  z-index: 1;
}

@keyframes show-progress {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
.load-status {
  animation: show-progress 0.12s 0.25s both;
  position: absolute;
  bottom: calc(var(--preview-footer-height) + 20px);
  left: 50%;
  transform: translateX(-50%);
  padding: 6px 10px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.55);
  color: var(--fg-0);
  font-size: 13px;
  white-space: nowrap;
  pointer-events: none;
}

.close,
.page-btn,
.reset {
  display: grid;
  place-items: center;
  height: 32px;
  padding: 0 8px;
  border: none;
  background: transparent;
  color: #eee;
  border-radius: 6px;
}
.close {
  position: absolute;
  top: 14px;
  right: 16px;
  z-index: 3;
  width: 32px;
  background: rgb(20 20 24 / 72%);
  -webkit-app-region: no-drag;
}
.page-btn:disabled {
  opacity: 0.3;
  cursor: default;
}
@media (hover: hover) {
  .overlay button:enabled:hover {
    color: white;
    background: var(--bg-3);
  }
}
.pager {
  position: absolute;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  padding: 3px;
  gap: 6px;
  border-radius: 9px;
  background: rgb(26 26 29 / 88%);
  border: 1px solid rgb(255 255 255 / 12%);
  color: #eee;
  font-variant-numeric: tabular-nums;
}
.page-index {
  min-width: 64px;
  text-align: center;
  user-select: none;
}
</style>
