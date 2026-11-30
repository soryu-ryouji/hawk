<script setup lang="ts">
// 连接分区（仅局域网 web 端）：token 注销（换身份重新输入）。局域网访问统一可读写。
const emit = defineEmits<{ logout: [] }>();
</script>

<template>
  <div class="pane">
    <div class="actions-left">
      <button class="danger" @click="emit('logout')">注销 token</button>
    </div>
  </div>
</template>

<style src="./settings-shared.css"></style>
