<script setup lang="ts">
import { computed, ref } from 'vue';
import Icon from '@/shared/ui/Icon.vue';
import FilterChip from './FilterChip.vue';

defineProps<{ color?: string }>();
const emit = defineEmits<{ select: [color?: string] }>();
const swatches = [
  '#ffb5b5',
  '#ffcf99',
  '#fff39a',
  '#a8e7b6',
  '#99e6ea',
  '#a4cfff',
  '#d1b4ff',
  '#ffb5db',
  '#ee4646',
  '#f99532',
  '#f7cf33',
  '#44bc5f',
  '#27b9bb',
  '#3384f6',
  '#9250e8',
  '#eb509d',
  '#972b36',
  '#a95c2a',
  '#a78932',
  '#27734e',
  '#186f7b',
  '#244791',
  '#622e93',
  '#9c3062',
  '#ffffff',
  '#d9d9d9',
  '#b5b5b5',
  '#929292',
  '#707070',
  '#4b4b4b',
  '#242424',
  '#000000',
];
const draft = ref('');
const hex = computed(() => (/^#?[\da-f]{6}$/i.test(draft.value) ? '#' + draft.value.slice(-6).toLowerCase() : undefined));
</script>

<template>
  <FilterChip v-slot="{ close }" name="颜色" :color="color" :value="color?.toUpperCase()" @open="draft = color ?? ''" @clear="emit('select')">
    <div class="palette">
      <button
        v-for="swatch in swatches"
        :key="swatch"
        :style="{ background: swatch }"
        :title="swatch.toUpperCase()"
        :aria-pressed="color === swatch"
        @click="
          emit('select', swatch);
          close();
        "
      />
    </div>
    <form
      @submit.prevent="
        if (hex) {
          emit('select', hex);
          close();
        }
      "
    >
      <input type="color" aria-label="选择颜色" :value="hex ?? '#3799ff'" @input="draft = ($event.target as HTMLInputElement).value" />
      <input v-model.trim="draft" aria-label="十六进制颜色" spellcheck="false" placeholder="#RRGGBB" maxlength="7" />
      <button type="submit" :disabled="!hex" title="应用颜色"><Icon name="check" /></button>
    </form>
  </FilterChip>
</template>

<style scoped>
.palette {
  display: grid;
  grid-template-columns: repeat(8, 21px);
  gap: 5px;
  padding: 8px;
}
.palette button {
  width: 100%;
  aspect-ratio: 1;
  padding: 0;
  border: 1px solid #ffffff14;
  border-radius: 50%;
}
.palette button:hover,
.palette button[aria-pressed='true'] {
  outline: 1.5px solid var(--fg-0);
  outline-offset: 1px;
}
form {
  display: flex;
  gap: 6px;
  padding: 5px 7px 7px;
}
input,
form button {
  height: 27px;
  width: 28px;
  padding: 0 4px;
}
input[type='color'] {
  padding: 0;
  cursor: pointer;
  border: 0;
}
input:not([type='color']) {
  flex: 1;
  font: 12px monospace;
  background: var(--bg-1);
  padding-inline: 8px;
}
form button {
  display: grid;
  place-items: center;
  color: var(--accent);
  background: var(--bg-3);
}
form button:disabled {
  color: var(--fg-1);
}
@media (pointer: coarse) {
  .palette {
    grid-template-columns: repeat(8, min(8vw, 29px));
    gap: 6px;
  }
  input,
  form button {
    height: 34px;
    width: 34px;
  }
}
</style>
