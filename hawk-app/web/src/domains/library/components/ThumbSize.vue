<script setup lang="ts">
import Icon from '@/shared/ui/Icon.vue';
import { THUMB_SIZE_MAX, THUMB_SIZE_MIN, THUMB_SIZE_STEP, useLibraryStore } from '../store';

defineProps<{ id?: string; showValue?: boolean }>();
const store = useLibraryStore();
</script>

<template>
  <div class="thumb-size" @dblclick.stop>
    <button title="缩小缩略图" :disabled="store.thumbSize <= THUMB_SIZE_MIN" @click="store.setUserThumbSize(store.thumbSize - THUMB_SIZE_STEP)">
      <Icon name="minus" :size="15" />
    </button>
    <input
      :id="id"
      type="range"
      :min="THUMB_SIZE_MIN"
      :max="THUMB_SIZE_MAX"
      :step="THUMB_SIZE_STEP"
      :value="store.thumbSize"
      :title="`缩略图尺寸 · ${store.thumbSize} px（Alt + 滚轮）`"
      aria-label="缩略图尺寸"
      :aria-valuetext="store.thumbSize + ' px'"
      @input="store.setUserThumbSize(($event.target as HTMLInputElement).valueAsNumber)"
    />
    <button title="放大缩略图" :disabled="store.thumbSize >= THUMB_SIZE_MAX" @click="store.setUserThumbSize(store.thumbSize + THUMB_SIZE_STEP)">
      <Icon name="plus" :size="15" />
    </button>
    <output v-if="showValue" :for="id">{{ store.thumbSize }} px</output>
  </div>
</template>

<style scoped>
.thumb-size {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  -webkit-app-region: no-drag;
}
button {
  display: grid;
  place-items: center;
  flex: none;
  width: 24px;
  height: 26px;
  border: 0;
  padding: 0;
  color: var(--fg-1);
  background: transparent;
}
button:disabled {
  opacity: 0.38;
}
@media (hover: hover) {
  button:enabled:hover {
    background: var(--hover);
    color: var(--fg-0);
  }
}
input {
  appearance: none;
  flex: 1;
  min-width: 0;
  height: 26px;
  border: 0;
  background: transparent;
  cursor: pointer;
}
input::-webkit-slider-runnable-track {
  height: 3px;
  background: #ffffff40;
  border-radius: 3px;
}
input::-webkit-slider-thumb {
  appearance: none;
  width: 11px;
  height: 11px;
  margin-top: -4px;
  border-radius: 50%;
  background: #fafafa;
  box-shadow: 0 1px 3px #0005;
}
input::-moz-range-track {
  height: 3px;
  border-radius: 3px;
  background: #ffffff40;
}
input::-moz-range-thumb {
  width: 11px;
  height: 11px;
  border: 0;
  background: #fafafa;
}
output {
  margin-left: 8px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
</style>
