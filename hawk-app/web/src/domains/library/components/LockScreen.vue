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
    <form class="panel" aria-labelledby="unlock-title" aria-describedby="unlock-note" :aria-busy="busy" @submit.prevent="submit">
      <span class="badge"><Icon name="lock" :size="25" /></span>
      <h2 id="unlock-title" :title="target?.name">{{ displayName }}</h2>
      <p id="unlock-note">此{{ dimLabel }}已锁定。输入密码可解锁全库。<br />关闭窗口后需重新解锁。</p>
      <PasswordInput
        :key="targetKey"
        ref="input"
        v-model="password"
        :busy="busy"
        label="内容锁密码"
        placeholder="输入内容锁密码"
        autocomplete="current-password"
        enterkeyhint="go"
        :aria-invalid="!!error"
        :aria-describedby="error ? 'unlock-error' : undefined"
        @input="error = ''"
        @keydown.enter.prevent="submit"
      />
      <p v-if="error" id="unlock-error" role="alert">{{ error }}</p>
      <button class="primary" type="submit" :disabled="busy || !password.trim()">{{ busy ? '正在解锁…' : '解锁' }}</button>
    </form>
  </div>
</template>

<style scoped>
.lock-screen {
  display: flex;
  min-height: 100%;
  padding-block: 20px;
}

.panel {
  width: min(304px, 100%);
  min-width: 0;
  margin: auto;
  text-align: center;
}

.badge {
  display: grid;
  place-items: center;
  width: 52px;
  height: 52px;
  margin: 0 auto 16px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--bg-2);
}

h2 {
  font-size: 17px;
  font-weight: 600;
  overflow-wrap: anywhere;
}

p {
  margin: 8px 0 20px;
  color: var(--fg-1);
  line-height: 1.6;
  overflow-wrap: anywhere;
  text-wrap: balance;
}

[role='alert'] {
  margin: 8px 0 0;
  font-size: 12px;
  text-align: left;
  color: color-mix(in srgb, var(--danger) 75%, white);
}

.primary {
  width: 100%;
  margin-top: 12px;
  padding: 9px;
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
