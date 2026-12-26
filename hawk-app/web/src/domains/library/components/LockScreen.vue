<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useLibraryStore } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';
import Icon from '@/shared/ui/Icon.vue';
import PasswordInput from '@/shared/ui/PasswordInput.vue';

// 保留侧栏导航。解锁成功后，store 原地重查并将此表单替换为网格。
const store = useLibraryStore();
const taxonomy = useTaxonomyStore();
const input = ref<InstanceType<typeof PasswordInput>>();
const password = ref('');
const error = ref('');
const busy = ref(false);
const target = computed(() => store.lockedView);
const targetKey = computed(() => target.value?.dimension + ':' + target.value?.name);
const dimLabel = computed(() => target.value && { folder: '文件夹', category: '分类', tag: '标签' }[target.value.dimension]);
const displayName = computed(() => (target.value?.dimension === 'folder' ? target.value.name.split('/').pop() : target.value?.name));

onMounted(() => input.value?.focus());
watch(
  targetKey,
  () => {
    password.value = '';
    error.value = '';
    input.value?.focus();
  },
  { flush: 'post' },
);

async function submit() {
  if (busy.value || !target.value || !password.value.trim()) return;
  const { dimension, name } = target.value;
  busy.value = true;
  error.value = '';
  try {
    const unlocked = await taxonomy.unlock(dimension, name, password.value, (message) => {
      if (target.value?.name !== name || target.value.dimension !== dimension) return;
      error.value = message;
      input.value?.focus(true);
    });
    if (unlocked) password.value = '';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="lock-screen">
    <form class="panel" aria-labelledby="unlock-title" :aria-busy="busy" @submit.prevent="submit">
      <h2 id="unlock-title" :title="target?.name" :aria-label="`${dimLabel}「${displayName}」已锁定`">
        <Icon name="lock" :size="16" />
        <span>{{ displayName }}</span>
      </h2>
      <PasswordInput
        :key="targetKey"
        ref="input"
        v-model="password"
        :busy="busy"
        label="内容锁密码"
        placeholder="密码"
        autocomplete="current-password"
        enterkeyhint="go"
        :aria-invalid="!!error"
        :aria-describedby="error ? 'unlock-error' : undefined"
        @input="error = ''"
        @keydown.enter.prevent="submit"
      />
      <button class="primary" type="submit" :disabled="busy || !password.trim()">{{ busy ? '解锁中…' : '解锁全库' }}</button>
      <p v-if="error" id="unlock-error" role="alert">{{ error }}</p>
    </form>
  </div>
</template>

<style scoped>
.lock-screen {
  display: flex;
  min-height: 100%;
  padding: 20px 12px;
}

.panel {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  width: min(320px, 100%);
  min-width: 0;
  margin: auto;
}

h2 {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  width: 100%;
  margin-bottom: 8px;
  font-size: 16px;
  font-weight: 600;
}

h2 span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.password-input {
  flex: 4 1 150px;
}

[role='alert'] {
  width: 100%;
  overflow-wrap: anywhere;
  font-size: 12px;
  color: color-mix(in srgb, var(--danger) 75%, white);
}

.primary {
  flex-grow: 1;
  padding: 9px 14px;
  border-radius: 8px;
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 500;
}

.primary:disabled {
  opacity: 0.5;
}

.primary:hover:enabled {
  filter: brightness(1.1);
}

@media (pointer: coarse) {
  .primary {
    min-height: 44px;
  }
}
</style>
