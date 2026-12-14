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
    <div class="actions-left">
      <button class="danger" :disabled="busy" @click="logout">退出登录</button>
      <span v-if="error" role="alert">{{ error }}</span>
    </div>
  </div>
</template>

<style src="./settings-shared.css"></style>
