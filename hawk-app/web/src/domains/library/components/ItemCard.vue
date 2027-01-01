<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { unlockQueryValue } from '@/shared/api/client';
import { api } from '@/shared/api/endpoints';
import { useImageSource } from '@/shared/composables/useImageSource';
import { THUMBNAIL_LOAD_OPTIONS } from '@/shared/lib/imageLoader';
import { thumbnailSizeFor } from '@/shared/lib/thumbnailSize';
import { dragPreview, startNativeItemsDrag, startItemsDrag } from '@/shared/lib/dnd';
import { useLibraryStore } from '../store';
import { hasShell, shell } from '@/shared/lib/platform';
import { useConnectionLabel } from '@/shared/connection';
import { itemKey, splitKey } from '../logic/viewLogic';
import { useLongPress } from '@/shared/composables/useLongPress';
import { CARD_META_H } from '../logic/layout';
import type { CardItem, Item, SkeletonItem } from '@/shared/types';
import VideoBadges from './VideoBadges.vue';
import Icon from '@/shared/ui/Icon.vue';

const { isLan } = useConnectionLabel();
const props = withDefaults(
  defineProps<{ item: SkeletonItem | Item; selected: boolean; width?: number; height?: number; pixelRatio: number; priority: 'normal' | 'low' | null }>(),
  {
    width: 0,
    height: 0,
  },
);
const emit = defineEmits<{
  select: [item: CardItem, e: MouseEvent];
  open: [item: CardItem];
  menu: [item: CardItem, e: MouseEvent];
}>();

const store = useLibraryStore();
const filename = computed(() => props.item.path.slice(props.item.path.lastIndexOf('/') + 1));
const item = computed<CardItem>(() => {
  if ('name' in props.item) return props.item;
  const base = filename.value;
  const dot = base.lastIndexOf('.');
  return { ...props.item, name: dot > 0 ? base.slice(0, dot) : base, ext: dot > 0 ? base.slice(dot + 1).toLowerCase() : '' };
});
const canThumbnail = computed(() => props.item.resource_kind === 'image' || (props.item.resource_kind === 'video' && props.item.media?.status !== 'failed'));
// 网格按卡片实际显示像素（CSS px × DPR）在 512/1024 两档间选择；其余类型没有缩略图，直接显示扩展名占位。
const thumbUrl = computed(() => (canThumbnail.value ? api.thumbnailUrl(props.item.id, thumbnailSizeFor(props.width, props.height, props.pixelRatio)) : null));
// 虚拟行比预热区宽。短距离回滚时保留已显示的同一张图，卡片卸载时由 useImageSource 释放。
const decodedUrl = ref<string | null>(null);
const {
  src: thumbSrc,
  failed: thumbFailed,
  retry: retryThumb,
  wakeNotFound,
} = useImageSource(thumbUrl, {
  ...THUMBNAIL_LOAD_OPTIONS,
  enabled: () => props.priority !== null || (decodedUrl.value !== null && decodedUrl.value === thumbUrl.value),
  priority: () => props.priority ?? 'low',
});
// ObjectURL 取回成功但浏览器解码失败（损坏文件等）时也退回占位，不留破图。
const decodeFailed = ref(false);

// 生成完成的更新可以唤醒正在等待的 404 重试。普通详情到达不会重启成功或在途的图片。
watch(
  () => props.item,
  (next, prev) => {
    if (!thumbFailed.value && !decodeFailed.value) {
      if ('name' in prev || next.width !== prev.width || next.height !== prev.height) wakeNotFound();
      return;
    }
    decodeFailed.value = false;
    retryThumb();
  },
);
watch([thumbUrl, () => props.priority !== null], ([url]) => {
  if (decodedUrl.value !== url) decodedUrl.value = null;
  decodeFailed.value = false;
});

// 切换图片或尺寸后忽略旧 ObjectURL 的事件。
function onThumbResult(e: Event) {
  if (!thumbSrc.value || (e.target as HTMLImageElement).getAttribute('src') !== thumbSrc.value) return;
  decodeFailed.value = e.type === 'error';
  decodedUrl.value = decodeFailed.value ? null : thumbUrl.value;
}

const cardStyle = computed(() => ({
  width: props.width ? props.width + 'px' : undefined,
  '--meta-h': CARD_META_H + 'px',
}));

/**
 * 拖到侧栏（文件夹/分类/标签）的拖拽源。Eagle 语义：拖未选中的项 → 改为单选它；
 * 拖已选中的项 → 带动整个选择集。回收站视图禁止拖出（服务端也拒绝移动回收站文件）。
 */
async function onDragStart(e: DragEvent) {
  if (!props.selected) store.select(itemKey(props.item.id, props.item.path));
  const keys = [...store.selection];
  if (!hasShell || store.isTrash || store.editLocked) {
    startItemsDrag(e, keys);
    return;
  }
  e.preventDefault();
  const preview = dragPreview((e.currentTarget as HTMLElement).querySelector('img'), keys.length);
  const icon = preview.toDataURL();
  const paths = keys.map((key) => splitKey(key).path);
  if (!isLan.value) {
    startNativeItemsDrag(keys, paths, undefined, icon);
    return;
  }
  const session = store.sessionId;
  const position = (event: MouseEvent) => {
    preview.style.transform = 'translate(' + (event.clientX + 12) + 'px,' + (event.clientY + 12) + 'px)';
  };
  position(e);
  document.body.append(preview);
  let released = false;
  const cancel = () => {
    preview.remove();
    released = true;
  };
  const moved = (event: MouseEvent) => {
    if (!(event.buttons & 1)) cancel();
    else position(event);
  };
  window.addEventListener('mouseup', cancel, true);
  window.addEventListener('mousedown', cancel, true);
  window.addEventListener('mousemove', moved, true);
  const hint = setTimeout(() => {
    if (!released && session === store.sessionId) store.showToast('正在准备原文件，请按住鼠标…');
  }, 250);
  try {
    const items = keys.map((key) => {
      const entry = store.skeleton[store.indexOfKey(key)];
      if (!entry) throw new Error('所选素材已变化');
      return { id: entry.id, path: entry.path, size: entry.size };
    });
    const token = await shell.prepareDrag(items, unlockQueryValue() ?? undefined);
    if (session !== store.sessionId) return;
    if (!token) store.showToast('无法准备原文件，请检查连接和访问权限');
    else if (released) store.showToast('原文件已准备，请重新拖动');
    else startNativeItemsDrag(keys, paths, token, icon);
  } catch {
    if (session === store.sessionId) store.showToast('无法拖出原文件，请尝试另存为');
  } finally {
    preview.remove();
    clearTimeout(hint);
    window.removeEventListener('mouseup', cancel, true);
    window.removeEventListener('mousedown', cancel, true);
    window.removeEventListener('mousemove', moved, true);
  }
}

// 长按（触屏/笔）→ 菜单：iOS 长按不派发 contextmenu，这里是移动端条目菜单的入口；
// 发与右键同款 menu 事件（菜单逻辑在 ItemGrid.onMenu）。长按后松手的首个 click 吞掉，
// 防触屏单击语义（选中/开预览）在菜单背后再触发。
const longPress = useLongPress((e) => emit('menu', item.value, e));

function onClick(e: MouseEvent) {
  if (longPress.consumeClick()) {
    return;
  }
  emit('select', item.value, e);
}
</script>

<template>
  <div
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
      <img v-if="thumbSrc && !decodeFailed" :src="thumbSrc" :alt="item.name" decoding="async" draggable="false" @load="onThumbResult" @error="onThumbResult" />
      <div v-else-if="!canThumbnail || thumbFailed || decodeFailed" class="placeholder">{{ item.ext || '?' }}</div>
      <VideoBadges v-if="item.resource_kind === 'video'" :duration="item.media?.duration_ms" />
      <span v-if="Number(item.star) > 0" class="star"><Icon name="star" :size="11" />{{ item.star }}</span>
    </div>
    <div class="meta">
      <div class="name" :title="filename">{{ filename }}</div>
      <div v-if="item.width && item.height" class="dims">{{ item.width }} × {{ item.height }}</div>
    </div>
  </div>
</template>

<style scoped>
.card {
  flex: none; /* 行内宽度由齐行网格精确分配，不允许伸缩 */
  border-radius: 6px;
  cursor: default;
  /* 禁 iOS 长按系统弹层：缩略图是 1024 压缩图，系统「存储图像」存到的不是原图，
     长按保存统一走条目菜单的「保存图片」（useLongPress） */
  -webkit-touch-callout: none;
}

@media (hover: hover) {
  .card:hover {
    background: var(--hover);
  }
  .card:hover .thumb {
    outline-color: color-mix(in srgb, var(--fg-1) 50%, transparent);
  }
}

.card.selected {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  box-shadow: 0 0 0 2px var(--accent);
}

.card.selected .dims {
  color: color-mix(in srgb, var(--fg-0) 80%, transparent);
}

.thumb {
  position: relative;
  overflow: hidden;
  border-radius: 6px;
  background: var(--bg-1);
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
  display: inline-flex;
  align-items: center;
  gap: 3px;
  right: 6px;
  top: 6px;
  background: rgb(14 15 17 / 75%);
  border-radius: 5px;
  padding: 2px 6px;
  color: #ffd26e;
  font-size: 11px;
  font-weight: 600;
  line-height: 14px;
}
.star .icon {
  fill: currentColor;
}

.meta {
  height: var(--meta-h);
  box-sizing: border-box;
  padding: 5px 5px 3px;
  overflow: hidden;
  text-align: center;
}

.name {
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
  color: var(--fg-0);
  font-size: 12px;
  line-height: 16px;
}

.dims {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  margin-top: 2px;
  color: var(--fg-1);
  font-size: 11px;
  line-height: 13px;
}
</style>
