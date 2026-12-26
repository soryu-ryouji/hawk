<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from '@/shared/ui/Icon.vue';
import { api } from '@/shared/api/endpoints';
import { formatDuration } from '@/shared/lib/format';
import { loadText, saveText, STORAGE_KEYS } from '@/shared/lib/persist';
import { shell } from '@/shared/lib/platform';

const props = defineProps<{ id: string; path: string; name?: string; fullscreen?: boolean }>();
const emit = defineEmits<{ state: [state: 'ready' | 'error']; toggleFullscreen: [] }>();

const video = ref<HTMLVideoElement>();
const playing = ref(false);
const currentMs = ref(0);
const durationMs = ref(0);
const volume = ref(1);
const muted = ref(false);
const loop = ref(loadText(STORAGE_KEYS.videoLoop) === '1');
const controlsVisible = ref(true);
const CONTROLS_HIDE_DELAY = 2500;
const source = computed(() => api.fileUrl(props.id, props.path));
const poster = computed(() => api.thumbnailUrl(props.id, 1024));
const timeText = computed(() => `${formatDuration(currentMs.value)} / ${formatDuration(durationMs.value)}`);
const seekStyle = computed(() => ({
  '--video-fill': `${durationMs.value > 0 ? Math.min(100, (currentMs.value / durationMs.value) * 100) : 0}%`,
}));
const volumeStyle = computed(() => ({ '--video-fill': `${(muted.value ? 0 : volume.value) * 100}%` }));
let released = false;
let mutedByPolicy = false;
let lastVolume = 1;
let controlsHovered = false;
let touchStart: { x: number; y: number } | null = null;
let touchMoved = false;
let hideTimer: ReturnType<typeof setTimeout> | undefined;

function clearHideTimer() {
  if (hideTimer !== undefined) {
    clearTimeout(hideTimer);
    hideTimer = undefined;
  }
}

function showControls() {
  controlsVisible.value = true;
}

function scheduleControlsHide() {
  clearHideTimer();
  if (!playing.value || controlsHovered) return;
  hideTimer = setTimeout(() => {
    hideTimer = undefined;
    if (playing.value && !controlsHovered) controlsVisible.value = false;
  }, CONTROLS_HIDE_DELAY);
}

function onActivity() {
  showControls();
  scheduleControlsHide();
}

function onControlsEnter() {
  controlsHovered = true;
  clearHideTimer();
  showControls();
}

function onControlsLeave() {
  controlsHovered = false;
  scheduleControlsHide();
}

function syncTime() {
  const el = video.value;
  if (!el) return;
  currentMs.value = Number.isFinite(el.currentTime) ? el.currentTime * 1000 : 0;
  if (Number.isFinite(el.duration)) durationMs.value = el.duration * 1000;
}

function syncVolume() {
  const el = video.value;
  if (!el) return;
  volume.value = el.volume;
  muted.value = el.muted;
  if (!el.muted && el.volume > 0) lastVolume = el.volume;
}

function release() {
  released = true;
  playing.value = false;
  clearHideTimer();
  showControls();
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
  if (document.visibilityState !== 'hidden') return;
  video.value?.pause();
  playing.value = false;
  clearHideTimer();
  showControls();
}

function onLoadedMetadata() {
  syncTime();
  emit('state', 'ready');
}

function onDurationChange() {
  const duration = video.value?.duration;
  if (duration != null && Number.isFinite(duration)) durationMs.value = duration * 1000;
}

function onTimeUpdate() {
  syncTime();
}

function onPlay() {
  playing.value = true;
  scheduleControlsHide();
}

function onWaiting() {
  clearHideTimer();
  showControls();
}

function onPlaying() {
  playing.value = true;
  scheduleControlsHide();
}

function onPause() {
  playing.value = false;
  clearHideTimer();
  showControls();
}

function onEnded() {
  if (video.value?.loop) {
    playing.value = true;
    scheduleControlsHide();
    return;
  }
  playing.value = false;
  clearHideTimer();
  showControls();
}

function toggleLoop() {
  loop.value = !loop.value;
  if (video.value) video.value.loop = loop.value;
  saveText(STORAGE_KEYS.videoLoop, loop.value ? '1' : '0');
}

function seekTo(milliseconds: number) {
  const el = video.value;
  if (!el || !Number.isFinite(el.duration)) return;
  const next = Math.max(0, Math.min(el.duration, milliseconds / 1000));
  el.currentTime = next;
  currentMs.value = next * 1000;
}

function onSeekInput(event: Event) {
  seekTo((event.target as HTMLInputElement).valueAsNumber);
}

function setVolume(value: number) {
  const el = video.value;
  if (!el) return;
  const next = Math.max(0, Math.min(1, value));
  mutedByPolicy = false;
  el.muted = false;
  el.volume = next;
  volume.value = next;
  muted.value = false;
  if (next > 0) lastVolume = next;
}

function onVolumeInput(event: Event) {
  setVolume((event.target as HTMLInputElement).valueAsNumber);
}

function toggleMute() {
  const el = video.value;
  if (!el) return;
  mutedByPolicy = false;
  if (el.muted || el.volume === 0) {
    el.muted = false;
    if (el.volume === 0) {
      el.volume = lastVolume > 0 ? lastVolume : 1;
    }
  } else {
    el.muted = true;
  }
  syncVolume();
}

function onKeyDown(event: KeyboardEvent) {
  const el = video.value;
  if (!el) return;
  onActivity();
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.target instanceof HTMLInputElement) return;
  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowRight': {
      event.preventDefault();
      if (!Number.isFinite(el.duration)) return;
      seekTo(el.currentTime * 1000 + (event.key === 'ArrowRight' ? 5000 : -5000));
      return;
    }
    case 'ArrowUp':
    case 'ArrowDown':
      event.preventDefault();
      setVolume(el.volume + (event.key === 'ArrowUp' ? 0.05 : -0.05));
      return;
  }
}

async function startPlayback() {
  const el = video.value;
  if (!el || released) return;
  mutedByPolicy = false;
  try {
    await el.play();
    playing.value = true;
    scheduleControlsHide();
  } catch (error) {
    if (released) return;
    const name = (error as DOMException | undefined)?.name;
    // 打开预览通常是键盘/点击用户操作，允许带声音播放；若浏览器仍拒绝，
    // 降级为静音自动播放，用户可通过音量控件恢复声音。
    if (name === 'NotAllowedError') {
      el.muted = true;
      mutedByPolicy = true;
      syncVolume();
      try {
        await el.play();
        playing.value = true;
        scheduleControlsHide();
      } catch {
        playing.value = false;
      }
    }
  }
}

async function togglePlayback() {
  const el = video.value;
  if (!el) return;
  if (el.paused || el.ended) {
    if (mutedByPolicy) {
      mutedByPolicy = false;
      el.muted = false;
      syncVolume();
    }
    try {
      await el.play();
      playing.value = true;
      scheduleControlsHide();
    } catch {
      playing.value = false;
    }
  } else {
    el.pause();
    playing.value = false;
    clearHideTimer();
    showControls();
  }
}

// 触屏点按画面只切换控件。拖动不触发跟随的 click，进度条由原生 range 独立处理。
function onPointerDown(event: PointerEvent) {
  touchStart = null;
  touchMoved = false;
  if (event.pointerType === 'touch' && event.target === video.value) {
    touchStart = { x: event.clientX, y: event.clientY };
    return;
  }
  onActivity();
}

function onPointerMove(event: PointerEvent) {
  if (event.pointerType !== 'touch') onActivity();
  else if (touchStart && Math.hypot(event.clientX - touchStart.x, event.clientY - touchStart.y) > 8) touchMoved = true;
}

function onPointerCancel() {
  touchMoved = true;
}

function onVideoClick() {
  if (touchStart) {
    touchStart = null;
    if (touchMoved) return;
    if (controlsVisible.value) {
      clearHideTimer();
      controlsVisible.value = false;
    } else onActivity();
    return;
  }
  video.value?.focus({ preventScroll: true });
  void togglePlayback();
}

const stopConnectionLost = shell.onConnectionLost(onDisconnect);
const stopServerRestarting = shell.onServerRestarting(onDisconnect);

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange);
  syncVolume();
  syncTime();
  void startPlayback();
});
onBeforeUnmount(() => {
  clearHideTimer();
  document.removeEventListener('visibilitychange', onVisibilityChange);
  stopConnectionLost();
  stopServerRestarting();
  release();
});
</script>

<template>
  <div
    class="track-img track-video video-shell"
    @pointermove="onPointerMove"
    @pointerdown="onPointerDown"
    @pointercancel="onPointerCancel"
    @keydown="onKeyDown"
  >
    <video
      ref="video"
      class="video-player"
      :src="source"
      :poster="poster"
      :aria-label="name ? `视频：${name}` : '视频预览'"
      tabindex="0"
      playsinline
      :loop="loop"
      preload="metadata"
      @click="onVideoClick"
      @loadedmetadata="onLoadedMetadata"
      @durationchange="onDurationChange"
      @timeupdate="onTimeUpdate"
      @seeked="onTimeUpdate"
      @play="onPlay"
      @playing="onPlaying"
      @waiting="onWaiting"
      @pause="onPause"
      @ended="onEnded"
      @volumechange="syncVolume"
      @error="onMediaError"
    />
    <div
      class="video-controls"
      :class="{ 'controls-hidden': !controlsVisible }"
      role="group"
      aria-label="视频控制"
      @focusin="onActivity"
      @pointerenter="onControlsEnter"
      @pointerleave="onControlsLeave"
    >
      <button class="video-btn" type="button" :title="playing ? '暂停' : '播放'" :aria-label="playing ? '暂停' : '播放'" @click="togglePlayback">
        <Icon :name="playing ? 'pause' : 'play'" :size="18" />
      </button>
      <span class="video-time"
        >{{ formatDuration(currentMs) }}<span class="duration"> / {{ formatDuration(durationMs) }}</span></span
      >
      <input
        class="video-slider video-seek"
        type="range"
        min="0"
        :max="Math.max(durationMs, 1)"
        step="100"
        :value="currentMs"
        :disabled="durationMs <= 0"
        :style="seekStyle"
        aria-label="播放进度"
        :aria-valuetext="timeText"
        @input="onSeekInput"
      />
      <div class="video-volume">
        <button
          class="video-btn"
          type="button"
          :title="muted || volume === 0 ? '取消静音' : '静音'"
          :aria-label="muted || volume === 0 ? '取消静音' : '静音'"
          @click="toggleMute"
        >
          <Icon :name="muted || volume === 0 ? 'volumeOff' : 'volume'" :size="18" />
        </button>
        <input
          class="video-slider video-volume-slider"
          type="range"
          min="0"
          max="1"
          step="0.01"
          :value="muted ? 0 : volume"
          :style="volumeStyle"
          aria-label="音量"
          @input="onVolumeInput"
        />
      </div>
      <button
        class="video-btn"
        :class="{ active: loop }"
        type="button"
        :title="loop ? '关闭循环播放' : '循环播放'"
        :aria-label="loop ? '关闭循环播放' : '循环播放'"
        :aria-pressed="loop"
        @click="toggleLoop"
      >
        <Icon name="repeat" :size="17" />
      </button>
      <button
        class="video-btn"
        type="button"
        :title="fullscreen ? '退出全屏' : '全屏'"
        :aria-label="fullscreen ? '退出全屏' : '全屏'"
        @click="emit('toggleFullscreen')"
      >
        <Icon name="fullscreen" :size="17" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.video-shell {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  background: #000;
}

.video-player {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
  outline: none;
  cursor: pointer;
}

.video-player:focus,
.video-player:focus-visible {
  outline: none;
}

.video-controls {
  position: absolute;
  bottom: max(12px, env(safe-area-inset-bottom));
  left: 50%;
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 6px;
  width: min(760px, calc(100% - 24px - env(safe-area-inset-left) - env(safe-area-inset-right)));
  box-sizing: border-box;
  padding: 3px 8px;
  border: 1px solid rgb(255 255 255 / 10%);
  border-radius: 10px;
  background: rgb(18 18 20 / 76%);
  backdrop-filter: blur(10px);
  color: #eee;
  transform: translateX(-50%);
  transition: opacity 0.18s ease;
  -webkit-app-region: no-drag;
  user-select: none;
}

.video-controls.controls-hidden {
  opacity: 0;
  pointer-events: none;
}

.video-btn {
  display: grid;
  flex: none;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #eee;
  cursor: pointer;
}

@media (hover: hover) {
  .video-controls button:hover {
    background: rgb(255 255 255 / 12%);
    color: #fff;
  }
}

.video-controls button.video-btn.active,
.video-controls button.video-btn.active:hover {
  background: color-mix(in srgb, var(--accent) 20%, transparent);
  color: var(--accent);
}

.video-controls button:focus,
.video-controls button:focus-visible,
.video-controls input:focus,
.video-controls input:focus-visible {
  outline: none;
  border-color: transparent;
}

.video-time {
  flex: none;
  min-width: 86px;
  color: #ddd;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: center;
  white-space: nowrap;
}

.video-slider {
  appearance: none;
  -webkit-appearance: none;
  height: 32px;
  touch-action: none;
  margin: 0;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: linear-gradient(to right, #f0f0f0 0 var(--video-fill), rgb(255 255 255 / 32%) var(--video-fill) 100%) center / 100% 3px no-repeat;
  cursor: pointer;
}

.video-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 12px;
  height: 12px;
  border: none;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 0 0 1px rgb(0 0 0 / 30%);
}

.video-slider::-moz-range-thumb {
  width: 12px;
  height: 12px;
  border: none;
  border-radius: 50%;
  background: #fff;
}

.video-seek {
  flex: 1;
  min-width: 40px;
}

.video-volume {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
}

.video-volume-slider {
  width: clamp(44px, 7vw, 88px);
  flex: none;
}

@media (pointer: coarse), (max-width: 560px) {
  .video-controls {
    gap: 2px;
    padding: 0 4px;
  }

  .video-volume-slider {
    display: none;
  }
  .video-time {
    min-width: 0;
    margin-right: 5px;
  }
}

@media (pointer: coarse) {
  .video-btn {
    width: 44px;
    height: 44px;
  }
  .video-slider {
    height: 44px;
  }
}

@media (max-width: 480px) {
  .duration {
    display: none;
  }
}
</style>
