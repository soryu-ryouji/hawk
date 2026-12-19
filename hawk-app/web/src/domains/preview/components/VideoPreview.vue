<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from '@/shared/api/endpoints';
import { shell } from '@/shared/lib/platform';

const props = defineProps<{ id: string; path: string; name?: string }>();
const emit = defineEmits<{ state: [state: 'ready' | 'error'] }>();

const video = ref<HTMLVideoElement>();
const source = computed(() => api.fileUrl(props.id, props.path));
const poster = computed(() => api.thumbnailUrl(props.id, 1024));
let released = false;

function release() {
  released = true;
  const el = video.value;
  if (!el) return;
  el.pause();
  el.removeAttribute('src');
  // 通知浏览器取消当前媒体请求并释放解码器；仅 pause 仍可能保留连接与音频资源。
  el.load();
}

function onDisconnect() {
  release();
  emit('state', 'error');
}

function onMediaError() {
  if (released) return;
  release();
  emit('state', 'error');
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') video.value?.pause();
}

function onKeyDown(event: KeyboardEvent) {
  const el = video.value;
  if (!el || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowRight': {
      event.preventDefault();
      if (!Number.isFinite(el.duration)) return;
      const delta = event.key === 'ArrowRight' ? 5 : -5;
      el.currentTime = Math.max(0, Math.min(el.duration, el.currentTime + delta));
      return;
    }
    case 'ArrowUp':
    case 'ArrowDown':
      event.preventDefault();
      el.volume = Math.max(0, Math.min(1, el.volume + (event.key === 'ArrowUp' ? 0.05 : -0.05)));
      return;
  }
}

async function startPlayback() {
  const el = video.value;
  if (!el || released) return;
  try {
    await el.play();
  } catch (error) {
    if (released) return;
    const name = (error as DOMException | undefined)?.name;
    // 打开预览通常是键盘/点击用户操作，允许带声音播放；若浏览器仍拒绝，
    // 降级为静音自动播放，用户可通过原生控件恢复声音。
    if (name === 'NotAllowedError') {
      el.muted = true;
      try {
        await el.play();
      } catch {
        // 原生 error 事件负责释放媒体并显示解码/格式错误；拒绝自动播放时保留控件。
      }
    }
  }
}

const stopConnectionLost = shell.onConnectionLost(onDisconnect);
const stopServerRestarting = shell.onServerRestarting(onDisconnect);

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange);
  void startPlayback();
});
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange);
  stopConnectionLost();
  stopServerRestarting();
  release();
});
</script>

<template>
  <video
    ref="video"
    class="track-img track-video"
    :src="source"
    :poster="poster"
    :aria-label="name ? `视频：${name}` : '视频预览'"
    controls
    playsinline
    preload="metadata"
    @keydown="onKeyDown"
    @loadedmetadata="emit('state', 'ready')"
    @error="onMediaError"
  />
</template>

<style scoped>
.track-video:focus,
.track-video:focus-visible {
  outline: none;
}
</style>
