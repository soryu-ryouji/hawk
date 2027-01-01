<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import Icon from '@/shared/ui/Icon.vue';
import { useFullscreen, useWindowSize } from '@vueuse/core';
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
import { imageLoader, ORIGINAL_LOAD_OPTIONS, PREVIEW_THUMBNAIL_LOAD_OPTIONS } from '@/shared/lib/imageLoader';
import RemoteImage from '@/shared/ui/RemoteImage.vue';
import type { Item } from '@/shared/types';
import VideoPreview from './VideoPreview.vue';

const props = defineProps<{ item: Item | null }>();
const emit = defineEmits<{ close: []; navigate: [step: 1 | -1] }>();

const store = useLibraryStore();
const preview = usePreviewStore();
const menu = useContextMenu();
const { narrow, touch } = useLayout();
const { isLan } = useConnectionLabel();
const overlay = ref<HTMLElement>();
const { isFullscreen, toggle: toggleFullscreen, exit: exitFullscreen } = useFullscreen(overlay);

// 始终按目标 key 取图（当前页 1024 底图 + 原图、邻页 1024 缩略图），避免慢网络下旧详情与新序号错位。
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
// 每个图片/视频槽位都铺 1024 缩略图底图（相邻页即最终图，当前页作为原图就绪前的底图）。
// 仅当前图片页额外请求原图，由绝对定位的原图层覆盖在底图上。
const thumbUrls = computed(() => {
  const urls = new Map<string, string>();
  for (const key of slots.value) {
    if (key) urls.set(key, api.thumbnailUrl(splitKey(key).id, 1024));
  }
  return urls;
});
const currentImageUrl = computed(() => {
  const key = current.value;
  return key && currentKind.value === 'image' ? api.fileUrl(splitKey(key).id, splitKey(key).path) : null;
});
const currentOriginalReady = computed(() => currentKind.value === 'image' && !loading.value && !failed.value);

function slotThumbUrl(key: string): string {
  return thumbUrls.value.get(key) ?? '';
}

// 只借用网格已有的小图。翻到已预取的邻页时直接使用 1024 底图。
const gridThumb = shallowRef<ReturnType<typeof imageLoader.acquireReady>>(null);
function releaseGridThumb() {
  gridThumb.value?.release();
  gridThumb.value = null;
}
watch(
  currentImageUrl,
  (url, _, onCleanup) => {
    if (!url || imageLoader.isReady(slotThumbUrl(current.value))) return;
    gridThumb.value = imageLoader.acquireReady(api.thumbnailUrl(splitKey(current.value).id, 512));
    onCleanup(releaseGridThumb);
  },
  { immediate: true },
);

function onThumbState(state: 'loading' | 'ready' | 'error', key: string | number | null) {
  if (state === 'ready' && key === slotThumbUrl(current.value)) releaseGridThumb();
}

// 右上角关闭 ×：仅「触屏且窄屏」（手机）隐藏——下拉关闭替代；触屏宽屏（iPad 横屏/触屏笔记本）
// 鼠标没有下拉手势，且 touch 判定含 maxTouchPoints>0，混合设备不能没有关闭按钮。
// 设置面板「预览模式隐藏关闭按钮」开启时全端隐藏（Esc/双击/触屏下拉仍可关闭）。
// 视频不挂载图片手势层，因此即使触屏窄屏/隐藏图片关闭按钮，也保留原生播放页的系统外关闭入口。
const showClose = computed(() => currentKind.value === 'video' || ((!touch.value || !narrow.value) && !preview.hidePreviewClose));

// 视口宽度（响应式）：carousel 轨道基准偏移 -100vw 依赖它；直接读 window.innerWidth 非响应式，
// 拖动窗口尺寸时图片 100vw 已变而 transform 仍是旧值，当前帧会漂移不居中
const { width: viewportW } = useWindowSize();

// 手机图片可左右滑动。视频和其他无滑动手势的页面保留显式翻页。
const showPager = computed(() => currentKind.value !== 'image' || !narrow.value || !touch.value);
const indexText = computed(() => {
  const i = preview.previewIndex;
  return i >= 0 ? `${i + 1} / ${store.total}` : '';
});

function onSlotState(key: string | number | null | undefined, state: 'loading' | 'ready' | 'error') {
  if (typeof key !== 'string' || key !== current.value) return;
  loading.value = state === 'loading';
  failed.value = state === 'error';
}

// RemoteImage 的 state 事件携带发出时的 stateKey；不要用回调时的 current 归属，
// 否则旧原图组件滞后派发的 ready/error 会落到刚切换的新 current 上。
function onRemoteState(state: 'loading' | 'ready' | 'error', key: string | number | null) {
  if (state === 'ready' && key === current.value) releaseGridThumb();
  onSlotState(key, state);
}

// 全屏目标是整个浮层，切换视频时保留导航；切回图片恢复普通预览。
watch(currentKind, (kind) => {
  if (kind !== 'video' && isFullscreen.value) void exitFullscreen();
});

function onEscape(event: KeyboardEvent) {
  if (event.defaultPrevented || menu.state.visible) return;
  if (isFullscreen.value) {
    event.preventDefault();
    void exitFullscreen();
  } else if (event.target instanceof HTMLInputElement) {
    event.preventDefault();
    emit('close');
  }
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
                  if (r === 'requested') store.showToast(`已请求下载${noun}`);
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

const imageStyle = computed(() => ({
  transform: `translate(${tx.value}px, ${ty.value}px) scale(${scale.value})`,
}));
const thumbStyle = computed(() => ({
  ...imageStyle.value,
  backgroundImage: gridThumb.value ? `url("${gridThumb.value.src}")` : undefined,
}));

// carousel 轨道：三张并排（前|当前|后），基准 translateX=-100vw 使当前图居中，swipeX 为跟手偏移
// （基准取响应式 viewportW：拖动窗口时轨道随视口重算，当前帧保持居中）
const trackStyle = computed(() => ({
  transform: `translate(${swipeX.value - viewportW.value}px, ${pullActive.value || pullAnim.value ? pullY.value : 0}px)`,
}));

// 图片边距对称，缩放、命中测试和 CSS contain 都以视口中心为基准。
const inset = computed(() => (narrow.value ? 0 : 0.05));
const overlayStyle = computed(() => ({
  '--image-padding': `${inset.value * 100}vh ${inset.value * 100}vw`,
  background: pullActive.value || pullAnim.value ? `rgba(12, 12, 14, ${Math.max(0, 1 - pullY.value / 420)})` : undefined,
}));

watch(current, () => {
  gestures.reset();
  failed.value = false;
  loading.value = true;
});

/** 平移模式只在实际图像外响应点击关闭。 */
function pointInImage(px: number, py: number): boolean {
  const dimensions = props.item ?? store.skeleton[preview.previewIndex];
  const iw = Number(dimensions?.width);
  const ih = Number(dimensions?.height);
  if (!iw || !ih) {
    return true;
  }
  const fit = Math.min(window.innerWidth / iw, window.innerHeight / ih) * (1 - 2 * inset.value);
  const w = iw * fit * scale.value;
  const h = ih * fit * scale.value;
  const cx = window.innerWidth / 2 + tx.value;
  const cy = window.innerHeight / 2 + ty.value;
  return Math.abs(px - cx) <= w / 2 && Math.abs(py - cy) <= h / 2;
}
</script>

<template>
  <Teleport to="body">
    <div
      ref="overlay"
      class="overlay"
      :class="{ 'video-mode': currentKind === 'video' }"
      role="dialog"
      :aria-label="currentKind === 'video' ? '视频预览' : currentKind === 'image' ? '图片预览' : '素材预览'"
      :style="overlayStyle"
      @wheel.prevent="currentKind === 'image' && onWheel($event)"
      @contextmenu.prevent="onMenu"
      @keydown.esc="onEscape"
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
              :fullscreen="isFullscreen"
              @toggle-fullscreen="toggleFullscreen().catch(() => {})"
              @state="onSlotState(key, $event)"
            />
            <RemoteImage
              v-else-if="key && (slotKind(key, i) === 'video' || slotKind(key, i) === 'image')"
              class="track-img"
              :class="{ covered: i === 1 && currentOriginalReady }"
              :src="slotThumbUrl(key)"
              alt=""
              :style="i === 1 ? thumbStyle : undefined"
              :image-options="PREVIEW_THUMBNAIL_LOAD_OPTIONS"
              :state-key="slotThumbUrl(key)"
              draggable="false"
              @state="onThumbState"
            />
            <div v-else-if="key" class="track-img track-slot unsupported">{{ i === 1 ? '暂不支持预览此类型' : '' }}</div>
            <div v-else class="track-img track-slot" />
          </template>
          <!--
            当前页原图：绝对定位在中间槽位（left: 100vw），叠在 1024 底图之上；不参与 flex 三槽布局。
            原图就绪前底图可见，原图就绪后隐藏底图。底图就绪只释放借用的小图，
            当前页 loading/error 只由原图层的事件驱动。原图与底图共用缩放和平移。
          -->
          <RemoteImage
            v-if="currentImageUrl"
            :key="current"
            class="track-original"
            :class="{ image: scale > 1 }"
            :src="currentImageUrl"
            :alt="item?.name ?? ''"
            :style="imageStyle"
            :image-options="ORIGINAL_LOAD_OPTIONS"
            :state-key="current"
            draggable="false"
            @state="onRemoteState"
          />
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
      <!-- Electron 按文档顺序处理拖动区，顶栏按钮必须排在拖动区之后。 -->
      <div v-if="hasShell" class="preview-drag-region" aria-hidden="true" @dblclick="toggleMaximized"></div>
      <nav v-if="showPager && (store.total > 1 || scale > 1)" class="pager" aria-label="预览导航">
        <template v-if="store.total > 1">
          <button class="page-btn" :disabled="!slots[0]" title="上一项" @click="emit('navigate', -1)"><Icon name="chevronLeft" :size="16" /></button>
          <span class="page-index">{{ indexText }}</span>
          <button class="page-btn" :disabled="!slots[2]" title="下一项" @click="emit('navigate', 1)"><Icon name="chevronRight" :size="16" /></button>
        </template>
        <button v-if="scale > 1" class="reset" title="恢复适应窗口" @click="gestures.reset">{{ Math.round(scale * 100) }}%</button>
      </nav>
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
  background: #0c0c0e;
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

/* 轨道和手势层始终占满视口，控件显隐不会改变画面位置。 */
.swipe-track {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

/* 手势层：覆盖媒体区承接 pointer 事件（命中测试与 pointer capture 始终有效）；
   位移由视觉层承载（transform 会改变元素命中区域，不能放在手势层上） */
.gesture {
  position: absolute;
  inset: 0;
  /* 触屏手势由 pointer 事件接管（滑动切换/捏合/拖拽平移），禁止浏览器默认触摸行为 */
  touch-action: none;
  cursor: grab;
}

.gesture.dragging {
  cursor: grabbing;
}

.track-row {
  position: relative;
  display: flex;
  align-items: center;
  height: 100%;
  will-change: transform;
}

.track-img,
.track-original {
  flex: none;
  width: 100vw;
  height: 100%;
  object-fit: contain;
  background: center / contain no-repeat content-box;
  padding: var(--image-padding);
  user-select: none;
  pointer-events: none;
  touch-action: none;
}

.track-original {
  position: absolute;
  top: 0;
  left: 100vw;
  z-index: 1;
}

/* 原图就绪后隐藏当前页底图（仍保留订阅与尺寸，切为邻页时可立即复用）。 */
.covered {
  opacity: 0;
}

.track-video {
  padding: 0;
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
  bottom: 56px;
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

.video-mode .load-status {
  top: 50%;
  bottom: auto;
  transform: translate(-50%, -50%);
}

.close,
.pager {
  position: absolute;
  z-index: 3;
  color: #eee;
  background: rgb(20 20 24 / 76%);
  border: none;
  border-radius: 8px;
  -webkit-app-region: no-drag;
  transition: opacity 0.16s;
}

.close {
  top: max(10px, env(safe-area-inset-top));
  right: max(12px, env(safe-area-inset-right));
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
}

.pager {
  bottom: max(6px, env(safe-area-inset-bottom));
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  font-variant-numeric: tabular-nums;
  font-size: 12px;
}

.page-index {
  padding: 0 5px;
  text-align: center;
  white-space: nowrap;
}

.page-btn,
.reset {
  display: grid;
  place-items: center;
  height: 28px;
  min-width: 30px;
  padding: 0 6px;
  border: none;
  background: transparent;
}
.page-btn:disabled {
  opacity: 0.3;
}
@media (hover: hover) {
  .overlay button:enabled:hover {
    color: white;
    background: var(--bg-3);
  }
}

.video-mode .pager {
  top: max(10px, env(safe-area-inset-top));
  bottom: auto;
}
.video-mode .page-btn {
  height: 32px;
}
@media (pointer: coarse) {
  .video-mode .page-btn,
  .close {
    width: 44px;
    height: 44px;
  }
}

.video-mode:has(.controls-hidden) :is(.pager, .close):not(:focus-visible, :has(:focus-visible)) {
  opacity: 0;
  pointer-events: none;
}
@media (hover: hover) {
  .video-mode:has(.controls-hidden) :is(.pager, .close):hover {
    opacity: 1;
    pointer-events: auto;
  }
}
</style>
