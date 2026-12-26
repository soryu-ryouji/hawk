<script setup lang="ts">
// Web 只在登录时提交一次访问密钥，后续请求由浏览器自动携带会话 Cookie。
import { ref } from 'vue';
import { ApiError } from '@/shared/api/client';
import { api } from '@/shared/api/endpoints';

const emit = defineEmits<{ connect: [] }>();

const accessKey = ref('');
const busy = ref(false);
const error = ref<string | null>(null);

async function submit() {
  const value = accessKey.value.trim();
  if (!value || busy.value) {
    return;
  }
  busy.value = true;
  error.value = null;
  try {
    await api.appSession(value);
    accessKey.value = '';
    emit('connect');
  } catch (e) {
    if (e instanceof ApiError && e.code === 'UNAUTHORIZED') {
      error.value = '访问密钥无效';
    } else {
      error.value = '无法连接素材库服务';
    }
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="connect">
    <img class="logo" :src="'./icon.png'" alt="hawk" />
    <div class="connect-card">
      <div class="title">连接素材库</div>
      <input v-model="accessKey" type="password" placeholder="访问密钥" aria-label="访问密钥" autocomplete="off" @keydown.enter="submit" />
      <div v-if="error" class="error">{{ error }}</div>
      <button class="primary" :disabled="busy || !accessKey.trim()" @click="submit">
        {{ busy ? '连接中…' : '连接' }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.connect {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 24px;
}

.logo {
  width: 96px;
  height: 96px;
}

.connect-card {
  width: 300px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px;
  border-radius: 8px;
  background: var(--bg-2);
  border: 1px solid var(--border);
}

.title {
  font-weight: 600;
  text-align: center;
}

.connect-card input {
  padding: 8px 10px;
}

.error {
  color: var(--danger);
  font-size: 12px;
  text-align: center;
}

.primary {
  padding: 8px 0;
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}

.primary:disabled {
  opacity: 0.4;
  cursor: default;
}
</style>
