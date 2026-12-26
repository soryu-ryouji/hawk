<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useLibraryStore } from '@/domains/library';

defineProps<{ floating?: boolean }>();
const store = useLibraryStore();

// 快速核对和零星的缩略图未命中不打断浏览。只延迟出现，归零立即隐藏。
function sustained(busy: () => boolean) {
  const visible = ref(false);
  watch(
    busy,
    (active, _, onCleanup) => {
      visible.value = false;
      if (!active) return;
      const timer = setTimeout(() => (visible.value = true), 800);
      onCleanup(() => clearTimeout(timer));
    },
    { immediate: true },
  );
  return visible;
}

const showIndex = sustained(() => !!store.indexProgress);
const showThumbs = sustained(() => !!store.taskBacklog);
const resources = computed(() => store.taskBacklog?.activeResources ?? []);
const resourceText = computed(() => {
  const first = resources.value[0];
  if (!first) return '';
  return resources.value.length > 1 ? `${first.path} 等 ${resources.value.length} 项` : first.path;
});
const percent = computed(() => {
  const p = store.indexProgress;
  return p?.total ? Math.min(100, ((p.processed ?? 0) / p.total) * 100) : null;
});
</script>

<template>
  <div v-if="showIndex || showThumbs" class="background-progress" :class="{ floating }">
    <div v-if="showIndex && store.indexProgress" class="index-progress" role="status">
      <div class="background-progress-summary">{{ store.indexProgressText }}</div>
      <div class="background-progress-track">
        <div class="bar" :class="{ indeterminate: percent === null }" :style="percent === null ? undefined : { width: percent + '%' }" />
      </div>
    </div>
    <div v-if="showThumbs && store.taskBacklog" class="thumbnail-progress" role="status">
      <div class="background-progress-summary">
        <span>生成缩略图</span>
        <span>剩余 {{ store.taskBacklog.pending + store.taskBacklog.active }} 项</span>
      </div>
      <div v-if="resourceText" class="background-progress-resource" :title="resources.map((r) => r.path).join('\n')">{{ resourceText }}</div>
      <div class="background-progress-track"><div class="bar indeterminate" /></div>
    </div>
  </div>
</template>

<style scoped>
.background-progress {
  flex: none;
  padding: 10px 14px;
  border-top: 1px solid var(--border);
  background: var(--bg-1);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.floating {
  position: fixed;
  right: 14px;
  bottom: 14px;
  width: min(252px, calc(100vw - 28px));
  pointer-events: none;
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 3px 12px rgb(0 0 0 / 20%);
}
.index-progress + .thumbnail-progress {
  margin-top: 10px;
}
.background-progress-summary {
  display: flex;
  justify-content: space-between;
}
.background-progress-resource {
  margin-top: 4px;
  overflow: hidden;
  color: var(--fg-1);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.background-progress-track {
  height: 3px;
  margin-top: 7px;
  overflow: hidden;
  border-radius: 2px;
  background: var(--bg-3);
}
.bar {
  height: 100%;
  background: var(--accent);
  transition: width 150ms ease;
}
@media (prefers-reduced-motion: no-preference) {
  .indeterminate {
    width: 40%;
    animation: slide 1.25s ease-in-out infinite alternate;
  }
}
@keyframes slide {
  to {
    transform: translateX(150%);
  }
}
</style>
