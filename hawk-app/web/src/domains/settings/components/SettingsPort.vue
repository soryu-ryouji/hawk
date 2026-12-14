<script setup lang="ts">
// 只有完成编辑才提交。草稿始终留在当前输入框，不参与其他设置的写入或二维码生成。
import { ref } from 'vue';
import { useLibraryStore } from '@/domains/library';
import { errorText } from '@/shared/lib/storeUtil';

const props = defineProps<{
  id: string;
  label: string;
  value: number | undefined;
  min: number;
  busy?: boolean;
  save: (port: number) => Promise<string | null>;
}>();
const store = useLibraryStore();
const draft = ref<string>();
const saving = ref(false);
const error = ref('');

function edit(e: Event) {
  error.value = '';
  draft.value = (e.target as HTMLInputElement).value;
}

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing) return;
  if (e.key === 'Escape' && draft.value !== undefined) {
    draft.value = undefined;
  } else if (e.key !== 'Enter') return;
  e.preventDefault();
  e.stopPropagation();
  (e.target as HTMLInputElement).blur();
}

async function commit(e: FocusEvent) {
  if (saving.value || draft.value === undefined) return;
  const input = e.target as HTMLInputElement;
  const text = draft.value.trim();
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < props.min || port > 65535) {
    error.value = `端口须为 ${props.min}–65535 之间的整数，已恢复原值。`;
    draft.value = undefined;
    return;
  }
  if (port === props.value) {
    draft.value = undefined;
    return;
  }
  saving.value = true;
  try {
    error.value = (await props.save(port)) ?? '';
  } catch (e) {
    error.value = errorText(e);
  } finally {
    saving.value = false;
    draft.value = undefined;
  }
  if (error.value && !input.getClientRects().length) store.showToast(props.label + '：' + error.value);
}
</script>

<template>
  <div class="settings-row">
    <label class="settings-label" :for="id">{{ label }}</label>
    <span class="settings-status" role="status">{{ saving ? '应用中…' : '' }}</span>
    <input
      :id="id"
      :value="draft ?? value"
      :aria-describedby="error ? id + '-error' : undefined"
      :data-port-draft="draft !== undefined ? '' : undefined"
      :disabled="value === undefined"
      :readonly="saving || busy"
      class="settings-input"
      type="text"
      inputmode="numeric"
      autocomplete="off"
      spellcheck="false"
      :placeholder="`${min} – 65535`"
      @input="edit"
      @blur="commit"
      @keydown="onKeydown"
    />
    <p v-if="error" :id="id + '-error'" class="field-error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.field-error {
  grid-column: 1 / -1;
}
</style>
