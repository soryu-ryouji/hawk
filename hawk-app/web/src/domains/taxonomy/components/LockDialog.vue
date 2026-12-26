<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { useTaxonomyStore } from '@/domains/taxonomy';
import PasswordInput from '@/shared/ui/PasswordInput.vue';

const props = defineProps<{
  mode: 'set' | 'change' | 'remove' | 'unlock';
  dimension: 'folder' | 'category' | 'tag';
  name: string;
}>();
const emit = defineEmits<{ close: [] }>();

const taxonomy = useTaxonomyStore();
const dialog = ref<HTMLDialogElement>();
const busy = ref(false);
const pressedBackdrop = ref(false);
const labels = { current: '当前密码', password: '新密码', confirm: '确认新密码' };
type Field = keyof typeof labels;
const values = reactive({ current: '', password: '', confirm: '' });
const error = ref<{ field: Field; message: string }>();
const hasLocks = computed(() => !!taxonomy.unlockTarget);
const fields = computed<Field[]>(() => {
  if (props.mode === 'change') return ['current', 'password', 'confirm'];
  if (props.mode === 'set' && !hasLocks.value) return ['password', 'confirm'];
  return ['current'];
});
const missing = computed(() => fields.value.find((field) => !values[field].trim()));
const dimLabel = computed(() => ({ folder: '文件夹', category: '分类', tag: '标签' })[props.dimension]);
const displayName = computed(() => (props.dimension === 'folder' ? props.name.split('/').pop() : props.name));
const title = computed(() => ({ set: '锁定' + dimLabel.value, change: '修改全库锁密码', remove: '移除内容锁', unlock: '解锁全部内容' })[props.mode]);
const showTarget = computed(() => props.mode === 'set' || props.mode === 'remove');
const primaryLabel = computed(() => ({ set: '锁定', change: '保存修改', remove: '移除锁', unlock: '解锁' })[props.mode]);

function focus(field: Field, select = false) {
  const input = dialog.value?.querySelector<HTMLInputElement>('#lock-' + field);
  input?.focus();
  if (select) input?.select();
}

onMounted(() => {
  document.body.classList.add('dialog-open');
  dialog.value?.showModal();
  focus(fields.value[0]);
});
onBeforeUnmount(() => {
  dialog.value?.close();
  document.body.classList.remove('dialog-open');
});

function cancel() {
  if (!busy.value) emit('close');
}

function showError(field: Field, message: string) {
  error.value = { field, message };
  focus(field, true);
}

async function submit() {
  if (busy.value) return;
  if (missing.value) {
    focus(missing.value);
    return;
  }
  if (fields.value.includes('confirm') && values.password !== values.confirm) {
    showError('confirm', '两次密码不一致');
    return;
  }
  busy.value = true;
  error.value = undefined;
  const { dimension, name, mode } = props;
  const onError = (message: string) => showError(fields.value[0], message);
  try {
    let saved: boolean;
    if (mode === 'unlock') {
      saved = await taxonomy.unlock(dimension, name, values.current, onError);
    } else if (mode === 'remove') {
      saved = await taxonomy.lockRemove(dimension, name, values.current, onError);
    } else if (mode === 'change') {
      saved = await taxonomy.lockSet(dimension, name, values.password, values.current, onError);
    } else {
      saved = await taxonomy.lockSet(dimension, name, hasLocks.value ? values.current : values.password, undefined, onError);
    }
    if (saved) emit('close');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="dialog"
      aria-modal="true"
      aria-labelledby="lock-title"
      :aria-describedby="showTarget ? 'lock-target' : undefined"
      @keydown.stop
      @keydown.esc.prevent="cancel"
      @cancel.prevent="cancel"
      @pointerdown="pressedBackdrop = $event.target === $event.currentTarget"
      @click.self="pressedBackdrop && cancel()"
    >
      <form novalidate :aria-busy="busy" @submit.prevent="submit">
        <header>
          <h2 id="lock-title">{{ title }}</h2>
          <span v-if="showTarget" id="lock-target" :title="name">{{ displayName }}</span>
        </header>
        <div v-for="(field, index) in fields" :key="field" class="field">
          <label :for="'lock-' + field">{{ labels[field] }}</label>
          <PasswordInput
            :id="'lock-' + field"
            v-model="values[field]"
            :label="labels[field]"
            :busy="busy"
            :autocomplete="field === 'current' ? 'current-password' : 'new-password'"
            :enterkeyhint="index === fields.length - 1 ? 'done' : 'next'"
            :aria-invalid="error?.field === field"
            :aria-describedby="error?.field === field ? 'lock-error' : undefined"
            @input="error = undefined"
            @keydown.enter.prevent="submit"
          />
          <p v-if="error?.field === field" id="lock-error" role="alert">{{ error.message }}</p>
        </div>
        <footer>
          <button type="button" :disabled="busy" @click="cancel">取消</button>
          <button type="submit" :class="mode === 'remove' ? 'danger' : 'primary'" :disabled="busy || !!missing">
            {{ busy ? '处理中…' : primaryLabel }}
          </button>
        </footer>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.dialog {
  width: min(380px, calc(100vw - 32px));
  max-height: calc(100dvh - 32px);
  margin: auto;
  padding: 0;
  color: var(--fg-0);
  background: var(--bg-1);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: 0 20px 60px #0006;
}

.dialog::backdrop {
  background: #0008;
}

form {
  display: grid;
  gap: 16px;
  padding: clamp(16px, 5vw, 22px);
}

header {
  display: flex;
  align-items: center;
  gap: 12px;
}

h2 {
  flex: none;
  font-size: 16px;
  font-weight: 600;
}

#lock-target {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fg-1);
}

.field {
  display: grid;
  gap: 7px;
}

[role='alert'] {
  font-size: 12px;
  overflow-wrap: anywhere;
  color: color-mix(in srgb, var(--danger) 75%, white);
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

button {
  min-width: 76px;
  padding: 8px 15px;
  border-radius: 8px;
}

.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}

button:disabled {
  opacity: 0.5;
}

footer button:hover:enabled {
  filter: brightness(1.1);
}

@media (pointer: coarse) {
  button {
    min-height: 44px;
  }
}
</style>
