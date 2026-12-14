<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { shell } from '@/shared/lib/platform';
import { useLibraryStore } from '@/domains/library';

const store = useLibraryStore();
const port = ref<number | null>(null);
const busy = ref(true);
const error = ref('');

async function update(enabled?: boolean) {
  busy.value = true;
  error.value = '';
  try {
    port.value = enabled === undefined ? await shell.getIntegrationPort() : await shell.setIntegrationEnabled(enabled);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}
onMounted(() => update());
</script>

<template>
  <div class="pane">
    <section class="settings-group">
      <div class="switch-row">
        <div>
          <h3>浏览器图片收集</h3>
          <p class="hint" role="status">{{ busy ? '正在读取服务状态…' : port ? '本机服务已启动 · 127.0.0.1:' + port : '本机服务已关闭' }}</p>
        </div>
        <button type="button" class="switch" role="switch" :aria-checked="!!port" aria-label="浏览器图片收集" :disabled="busy" @click="update(!port)">
          <span class="track" />
        </button>
      </div>
      <div class="destination">
        <span>当前素材库</span><strong>{{ store.library?.name || '尚未连接' }}</strong>
      </div>
    </section>
    <p v-if="error" class="field-error" role="alert">{{ error }}</p>
    <p class="hint">开启后，hawk 浏览器扩展可将网页图片保存到当前素材库。切换设备或素材库后，请在扩展中重新选择保存位置。</p>
    <dl>
      <dt>保存单张</dt>
      <dd>右键点击网页图片，选择「保存图片到 hawk」。</dd>
      <dt>指定文件夹</dt>
      <dd>拖动网页图片，松开到目标文件夹上。</dd>
      <dt>批量收集</dt>
      <dd>点击浏览器工具栏中的 hawk 图标，选择本页图片。</dd>
    </dl>
  </div>
</template>

<style scoped>
.settings-group {
  flex: none;
  padding: 16px;
}
.switch-row {
  align-items: center;
}
h3 {
  font-size: 14px;
}
.switch {
  border: 0;
  padding: 0;
  background: none;
}
.switch[aria-checked='true'] .track {
  background: var(--accent);
  border-color: var(--accent);
}
.switch[aria-checked='true'] .track::after {
  transform: translateX(14px);
  background: white;
}
.destination {
  display: flex;
  gap: 14px;
  justify-content: space-between;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  max-width: 65%;
}
.hint,
dl {
  line-height: 1.65;
}
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 12px 16px;
  margin-top: 8px;
}
dt {
  color: var(--fg-1);
}
</style>
