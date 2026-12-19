<script setup lang="ts">
import Icon from '@/shared/ui/Icon.vue';
import { formatDuration } from '@/shared/lib/format';

defineProps<{ duration?: number | null }>();
</script>

<template>
  <span class="video-badge play-badge" aria-hidden="true"><Icon name="play" :size="13" /></span>
  <span v-if="duration != null" class="video-badge duration-badge">{{ formatDuration(Number(duration)) }}</span>
</template>

<style scoped>
.video-badge {
  position: absolute;
  bottom: 5px;
  display: flex;
  align-items: center;
  min-height: 20px;
  box-sizing: border-box;
  border-radius: 4px;
  background: rgb(0 0 0 / 68%);
  color: #fff;
  line-height: 1;
  pointer-events: none;
}

.play-badge {
  left: 5px;
  justify-content: center;
  width: 24px;
}

.duration-badge {
  right: 5px;
  padding: 3px 5px;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
</style>
