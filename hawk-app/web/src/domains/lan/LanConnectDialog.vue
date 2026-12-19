<script setup lang="ts">
// 手动局域网连接：地址 Enter 前进到密钥，密钥 Enter 提交。
import { onMounted, onUnmounted, ref, watch } from 'vue';
import Icon from '@/shared/ui/Icon.vue';

const props = withDefaults(defineProps<{ busy?: boolean; error?: string }>(), { busy: false, error: '' });
const emit = defineEmits<{ connect: [input: { url: string; accessKey: string }]; cancel: [] }>();

const url = ref('');
const accessKey = ref('');
const urlInput = ref<HTMLInputElement | null>(null);
const keyInput = ref<HTMLInputElement | null>(null);
const submitted = ref(false);
let downOnMask = false;

watch(
  () => props.busy,
  (busy, wasBusy) => {
    if (wasBusy && !busy) {
      submitted.value = false;
    }
  },
);

onMounted(() => {
  document.body.classList.add('dialog-open');
  urlInput.value?.focus();
});
onUnmounted(() => document.body.classList.remove('dialog-open'));

function focusAccessKey(): void {
  if (url.value.trim()) {
    keyInput.value?.focus();
  }
}

function submit(): void {
  const target = url.value.trim();
  const key = accessKey.value.trim();
  if (props.busy || submitted.value || !target || !key) {
    return;
  }
  submitted.value = true;
  emit('connect', { url: target, accessKey: key });
}

function cancel(): void {
  if (!props.busy && !submitted.value) {
    emit('cancel');
  }
}

function onMaskDown(event: PointerEvent): void {
  downOnMask = event.target === event.currentTarget;
}

function onMaskUp(event: PointerEvent): void {
  if (downOnMask && event.target === event.currentTarget) {
    cancel();
  }
  downOnMask = false;
}
</script>

<template>
  <Teleport to="body">
    <div class="mask" @pointerdown="onMaskDown" @pointerup="onMaskUp">
      <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="lan-connect-title" @keydown.stop @keydown.esc.prevent="cancel">
        <header class="heading">
          <h2 id="lan-connect-title">连接局域网设备</h2>
          <button class="close" type="button" title="关闭" aria-label="关闭" :disabled="props.busy" @click="cancel">
            <Icon name="close" :size="17" />
          </button>
        </header>

        <form class="form" @submit.prevent="submit">
          <label class="field">
            <span>设备地址（端口可省略）</span>
            <input
              ref="urlInput"
              v-model="url"
              type="text"
              placeholder="192.168.1.5"
              autocomplete="off"
              autocapitalize="none"
              enterkeyhint="next"
              spellcheck="false"
              :disabled="props.busy"
              @keydown.enter.prevent="focusAccessKey"
            />
          </label>
          <label class="field">
            <span>访问密钥</span>
            <input
              ref="keyInput"
              v-model="accessKey"
              type="password"
              placeholder="hk-…"
              autocomplete="off"
              autocapitalize="none"
              enterkeyhint="done"
              spellcheck="false"
              :disabled="props.busy"
              @keydown.enter.prevent="submit"
            />
          </label>
          <p v-if="props.error" class="error" role="alert">{{ props.error }}</p>
          <div class="actions">
            <button type="button" :disabled="props.busy" @click="cancel">取消</button>
            <button class="primary" type="submit" :disabled="props.busy || submitted || !url.trim() || !accessKey.trim()">
              {{ props.busy || submitted ? '连接中…' : '连接' }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.62);
  backdrop-filter: blur(5px);
}

.dialog {
  width: min(420px, 100%);
  padding: 22px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg-1);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.46);
}

.heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.heading h2 {
  font-size: 17px;
  font-weight: 600;
}

.close {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  flex: none;
  padding: 0;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--fg-1);
}

.form {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin-top: 24px;
}

.field {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  text-align: left;
  color: var(--fg-1);
  font-size: 12px;
  font-weight: 500;
}

.field input {
  width: 100%;
  padding: 11px 12px;
  border-radius: 8px;
  background: var(--bg-0);
  color: var(--fg-0);
  font-size: 14px;
  transition:
    border-color 120ms ease,
    box-shadow 120ms ease;
}

.field input:focus {
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 14%, transparent);
}

.field input::placeholder {
  color: color-mix(in srgb, var(--fg-1) 62%, transparent);
}

.error {
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger) 9%, transparent);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.5;
  user-select: text;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 9px;
  margin-top: 2px;
}

.actions button {
  min-width: 76px;
  padding: 8px 16px;
  border-radius: 8px;
}

.actions .primary {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}

button:disabled {
  cursor: default;
  opacity: 0.5;
}
</style>
