<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useSuggestionKeys } from '@/shared/composables/useSuggestionKeys';

const text = defineModel<string>({ required: true });
const props = defineProps<{ options: string[]; placeholder: string }>();
const emit = defineEmits<{ confirm: []; cancel: []; blur: [] }>();
const field = ref<HTMLInputElement>();
const results = computed(() => {
  const needle = text.value.trim().toLowerCase();
  const matches: string[] = [];
  for (const name of props.options) {
    if (name.toLowerCase().includes(needle)) matches.push(name);
    if (matches.length === 8) break;
  }
  return matches;
});
const { active, listId, onKeydown } = useSuggestionKeys(results, confirm, () => emit('cancel'));
onMounted(() => {
  field.value?.focus();
  field.value?.select();
});
function confirm(index: number) {
  const match = results.value[index];
  if (match) text.value = match;
  emit('confirm');
}
</script>

<template>
  <div class="suggestions">
    <input
      ref="field"
      v-model="text"
      :placeholder="placeholder"
      autocomplete="off"
      role="combobox"
      :aria-label="placeholder"
      :aria-expanded="!!results.length"
      :aria-controls="listId"
      :aria-activedescendant="active >= 0 ? listId + '-' + active : undefined"
      @keydown="onKeydown"
      @blur="emit('blur')"
    />
    <div v-if="results.length" :id="listId" role="listbox">
      <button
        v-for="(name, i) in results"
        :id="listId + '-' + i"
        :key="name"
        role="option"
        :aria-selected="i === active"
        :title="name"
        type="button"
        tabindex="-1"
        @mousedown.prevent
        @click="confirm(i)"
      >
        {{ name }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.suggestions {
  width: 100%;
  min-width: 0;
}
input {
  width: 100%;
  padding: 6px 8px;
  background: var(--bg-1);
}
[role='listbox'] {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  margin-top: 5px;
}
button {
  padding: 5px 8px;
  text-align: left;
  background: transparent;
  border: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
button[aria-selected='true'] {
  background: color-mix(in srgb, var(--accent) 24%, transparent);
}
</style>
