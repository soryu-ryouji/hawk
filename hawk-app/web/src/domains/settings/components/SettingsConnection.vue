<script setup lang="ts">
import { ref } from 'vue';
import { ApiError } from '@/shared/api/client';
import { api } from '@/shared/api/endpoints';

const busy = ref(false);
const error = ref('');

async function logout() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await api.deleteAppSession();
  } catch (e) {
    if (!(e instanceof ApiError && e.httpStatus === 401)) {
      error.value = '退出失败，请检查连接后重试';
      busy.value = false;
      return;
    }
  }
  // 重载同时关闭 SSE、清空当前库数据与解锁票据，重新检查会话。
  location.reload();
}
</script>

<template>
  <div class="pane">
    <div class="settings-group">
      <div class="pref-row">
        <span class="pref-label">当前会话</span>
        <button class="danger" :disabled="busy" @click="logout">退出登录</button>
      </div>
      <p v-if="error" class="settings-message error" role="alert">{{ error }}</p>
    </div>
  </div>
</template>
