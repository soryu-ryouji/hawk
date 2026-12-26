<script setup lang="ts">
import { ref } from 'vue';
import SuggestionInput from './SuggestionInput.vue';

const props = defineProps<{
  title: string;
  placeholder?: string;
  suggestions?: string[];
  defaultValue?: string;
  /** 点击遮罩是否取消（默认 true）；预填内容的对话框传 false 防误触丢失输入 */
  dismissOnMask?: boolean;
}>();
const emit = defineEmits<{ confirm: [value: string]; cancel: [] }>();

// 预填默认值（重命名场景）：对话框每次条件渲染重建，取一次初值即可
const text = ref(props.defaultValue ?? '');
// 提交守卫：Enter 按键重复（auto-repeat）在父组件即除对话框前可能多次触发 confirm
let submitted = false;

const vFocus = {
  mounted(el: HTMLInputElement) {
    el.focus();
    el.select();
  },
};

function confirm() {
  if (submitted) {
    return;
  }
  const value = text.value.trim();
  if (value) {
    submitted = true;
    emit('confirm', value);
  } else {
    emit('cancel');
  }
}

function onMaskClick(): void {
  if (props.dismissOnMask !== false) {
    emit('cancel');
  }
}
</script>

<template>
  <Teleport to="body">
    <div class="mask" @click.self="onMaskClick">
      <div class="dialog" role="dialog" aria-modal="true" :aria-label="title" @keydown.esc.stop="!$event.isComposing && emit('cancel')">
        <div class="title">{{ title }}</div>
        <SuggestionInput
          v-if="suggestions"
          v-model="text"
          :options="suggestions"
          :placeholder="placeholder ?? title"
          @confirm="confirm"
          @cancel="emit('cancel')"
        />
        <input v-else v-model="text" v-focus :placeholder="placeholder ?? ''" @keydown.enter="!$event.isComposing && confirm()" />
        <div class="actions">
          <button @click="emit('cancel')">取消</button>
          <button class="primary" @click="confirm">确定</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 150;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.5);
}

.dialog {
  width: min(360px, 92vw);
  max-height: 88vh;
  overflow-y: auto;
  padding: 20px;
  border-radius: 12px;
  background: var(--bg-2);
  border: 1px solid var(--popup-border);
  box-shadow: var(--popup-shadow);
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.title {
  font-size: 15px;
  font-weight: 600;
}

.dialog input {
  padding: 8px 10px;
  background: var(--bg-0);
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.actions button {
  min-width: 72px;
  padding: 6px 14px;
}
.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
</style>
