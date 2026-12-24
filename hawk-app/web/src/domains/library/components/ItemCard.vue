<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useDevicePixelRatio } from '@vueuse/core';
import { api } from '@/shared/api/endpoints';
import { useImageSource } from '@/shared/composables/useImageSource';
import { useInViewport } from '@/shared/composables/useInViewport';
import { THUMBNAIL_LOAD_OPTIONS } from '@/shared/lib/imageLoader';
import { thumbnailSizeFor } from '@/shared/lib/thumbnailSize';
import { startItemsDrag } from '@/shared/lib/dnd';
import { useLibraryStore } from '../store';
import { itemKey } from '../logic/viewLogic';
import { useLongPress } from '@/shared/composables/useLongPress';
import { CARD_META_H } from '../logic/layout';
import type { Item } from '@/shared/types';
import VideoBadges from './VideoBadges.vue';

const props = withDefaults(defineProps<{ item: Item; selected: boolean; width?: number; height?: number; viewportRoot?: HTMLElement | null }>(), {
  width: 0,
  height: 0,
  viewportRoot: null,
});
const emit = defineEmits<{
  select: [item: Item, e: MouseEvent];
  open: [item: Item];
  menu: [item: Item, e: MouseEvent];
}>();

const store = useLibraryStore();
const { pixelRatio } = useDevicePixelRatio();
const canThumbnail = computed(() => props.item.resource_kind === 'image' || props.item.resource_kind === 'video');
// 网格按卡片实际显示像素（CSS px × DPR）在 512/1024 两档间选择；其余类型没有缩略图，直接显示扩展名占位。
const thumbUrl = computed(() => (canThumbnail.value ? api.thumbnailUrl(props.item.id, thumbnailSizeFor(props.width, props.height, pixelRatio.value)) : null));
// 只在卡片接近网格滚动容器视口（含 200px 预热区）时取图；root 必须是 .grid-scroll，
// 否则 rootMargin 无法扩展内部滚动容器的 scrollport。离屏（但仍在 overscan 挂载）取消并释放 ObjectURL。
const cardEl = ref<HTMLElement | null>(null);
const inViewport = useInViewport(cardEl, { root: () => props.viewportRoot, rootMargin: '200px 0px' });
const {
  src: thumbSrc,
  failed: thumbFailed,
  retry: retryThumb,
} = useImageSource(thumbUrl, {
  ...THUMBNAIL_LOAD_OPTIONS,
  enabled: inViewport,
});
// ObjectURL 取回成功但浏览器解码失败（损坏文件等）时也退回占位，不留破图。
const decodeFailed = ref(false);

// 缩略图就绪后后端补发 item.updated：只有 404（重试耗尽）或解码失败时才立即重试。
// 仍在加载中的普通元数据更新不取消/重启在途下载；已成功显示的图也不重新请求（沿用既有行为：
// 成功图的 src 不变、不因 item.updated 强制重新拉取）。
watch(
  () => props.item,
  () => {
    if (!thumbFailed.value && !decodeFailed.value) return;
    decodeFailed.value = false;
    retryThumb();
  },
);
watch([thumbUrl, inViewport], () => {
  decodeFailed.value = false;
});

// 只接受当前 ObjectURL 的解码失败；切换图片/尺寸后旧 <img> 滞后派发的 error 不覆盖新图。
function onThumbError(e: Event) {
  if (thumbSrc.value && (e.target as HTMLImageElement).getAttribute('src') === thumbSrc.value) {
    decodeFailed.value = true;
  }
}

const cardStyle = computed(() => ({
  width: props.width ? props.width + 'px' : undefined,
  '--meta-h': CARD_META_H + 'px',
}));

/**
 * 拖到侧栏（文件夹/分类/标签）的拖拽源。Eagle 语义：拖未选中的项 → 改为单选它；
 * 拖已选中的项 → 带动整个选择集。回收站视图禁止拖出（服务端也拒绝移动回收站文件）。
 */
function onDragStart(e: DragEvent) {
  if (!props.selected) {
    store.select(itemKey(props.item.id, props.item.path));
  }
  startItemsDrag(e, store.selection);
}

// 长按（触屏/笔）→ 菜单：iOS 长按不派发 contextmenu，这里是移动端条目菜单的入口；
// 发与右键同款 menu 事件（菜单逻辑在 ItemGrid.onMenu）。长按后松手的首个 click 吞掉，
// 防触屏单击语义（选中/开预览）在菜单背后再触发。
const longPress = useLongPress((e) => emit('menu', props.item, e));

function onClick(e: MouseEvent) {
  if (longPress.consumeClick()) {
    return;
  }
  emit('select', props.item, e);
}
</script>

<template>
  <div
    ref="cardEl"
    class="card"
    :class="{ selected }"
    :style="cardStyle"
    :draggable="!store.isTrash && !store.editLocked"
    @click="onClick"
    @dblclick="!$event.shiftKey && !$event.metaKey && !$event.ctrlKey && emit('open', item)"
    @contextmenu.prevent="emit('menu', item, $event)"
    @pointerdown="longPress.down"
    @pointermove="longPress.move"
    @pointerup="longPress.end"
    @pointercancel="longPress.end"
    @dragstart="onDragStart"
  >
    <div class="thumb" :style="height ? { height: height + 'px' } : { aspectRatio: '1' }">
      <img v-if="thumbSrc && !decodeFailed" :src="thumbSrc" :alt="item.name" decoding="async" draggable="false" @error="onThumbError" />
      <div v-else-if="!canThumbnail || thumbFailed || decodeFailed" class="placeholder">{{ item.ext || '?' }}</div>
      <VideoBadges v-if="item.resource_kind === 'video'" :duration="item.media?.duration_ms" />
      <span v-if="Number(item.star) > 0" class="star">★{{ item.star }}</span>
    </div>
    <div class="meta">
      <div class="name" :title="`${item.name}.${item.ext}`">{{ item.name }}.{{ item.ext }}</div>
      <div class="dims">{{ item.width }} × {{ item.height }}</div>
    </div>
  </div>
</template>

<style scoped>
.card {
  flex: none; /* 行内宽度由齐行网格精确分配，不允许伸缩 */
  border-radius: 5px;
  transition: background-color 90ms ease;
  cursor: default;
  /* 禁 iOS 长按系统弹层：缩略图是 1024 压缩图，系统「存储图像」存到的不是原图，
     长按保存统一走条目菜单的「保存图片」（useLongPress） */
  -webkit-touch-callout: none;
}

@media (hover: hover) {
  .card:hover {
    background: var(--bg-2);
  }
  .card:hover .thumb {
    outline-color: color-mix(in srgb, var(--fg-1) 50%, transparent);
  }
}

.card.selected {
  background: color-mix(in srgb, var(--accent) 20%, transparent);
  outline: 2px solid var(--accent);
}

.card.selected .dims {
  color: color-mix(in srgb, var(--fg-0) 80%, transparent);
}

.thumb {
  position: relative;
  overflow: hidden;
  border-radius: 5px;
  background: #171717;
  outline: 1px solid rgb(255 255 255 / 6%);
  outline-offset: -1px;
}

/* Eagle 观感：单元格与图片同宽高比，完整显示 */
.thumb img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}

.placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fg-1);
  font-size: 20px;
  text-transform: uppercase;
}

.star {
  position: absolute;
  right: 5px;
  top: 4px;
  background: rgb(0 0 0 / 64%);
  border-radius: 4px;
  padding: 2px 5px;
  color: #ffd26e;
  font-size: 11px;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.8);
}

.meta {
  /* 定高（--meta-h）：行距按它计算，与 ItemGrid 的 CARD_META_H 同一来源； Eagle 式预留 3 行（标题 2 + 像素 1） */
  height: var(--meta-h, 54px);
  box-sizing: border-box;
  padding: 6px 6px 4px;
  overflow: hidden;
  text-align: center;
}

/* 标题最多两行，超出省略（line-clamp 替代 nowrap + text-overflow） */
.name {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  color: var(--fg-0);
  font-size: 12px;
  line-height: 14px;
  word-break: break-all;
}

.dims {
  overflow: hidden;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  margin-top: 2px;
  color: var(--fg-1);
  font-size: 11px;
  line-height: 13px;
}
</style>
