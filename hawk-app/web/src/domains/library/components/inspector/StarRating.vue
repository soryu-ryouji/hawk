<script setup lang="ts">
import { ref } from 'vue';
import Icon from '@/shared/ui/Icon.vue';

const props = defineProps<{ modelValue: number }>();
const emit = defineEmits<{ 'update:modelValue': [value: number] }>();

const hover = ref(-1);

function starClass(i: number) {
  const active = hover.value >= 0 ? hover.value : props.modelValue;
  return i < active ? 'on' : 'off';
}

function rate(i: number) {
  // 点当前星值 → 清零
  emit('update:modelValue', props.modelValue === i + 1 ? 0 : i + 1);
}
</script>

<template>
  <span class="rating" @mouseleave="hover = -1">
    <button
      v-for="i in 5"
      :aria-label="modelValue === i ? '清除评分' : i + ' 星'"
      :aria-pressed="modelValue === i"
      :key="i"
      class="star"
      :class="starClass(i - 1)"
      @mouseenter="hover = i"
      @click="rate(i - 1)"
    >
      <Icon name="star" :size="15" />
    </button>
  </span>
</template>

<style scoped>
.rating {
  display: inline-flex;
  vertical-align: top;
}

.star {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  background: transparent;
  border: none;
  padding: 0;
}

.star.on {
  color: #f6bb45;
}
.star.on .icon {
  fill: currentColor;
}

.star.off {
  color: var(--fg-1);
}
</style>
