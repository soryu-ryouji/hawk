<script setup lang="ts">
// 局域网网站访问：开关与访问地址。访问密钥统一由「连接密钥」管理，这里不再维护第二份列表。
import { onMounted, ref } from 'vue';
import { useClipboard } from '@vueuse/core';
import { errorText } from '@/shared/lib/storeUtil';
import { useLibraryStore } from '@/domains/library';
import { shell } from '@/shared/lib/platform';
import Icon from '@/shared/ui/Icon.vue';
import { useLanSettingsStore } from '../lanSettings';

const store = useLibraryStore();
const lan = useLanSettingsStore();
const addresses = ref<string[]>([]);
const addressError = ref('');
const changeError = ref('');
const pendingEnabled = ref<boolean>();
const { copy: copyText } = useClipboard({ legacy: true });

onMounted(async () => {
  await lan.load();
  try {
    addresses.value = await shell.lanAddresses();
  } catch (e) {
    addressError.value = `读取本机地址失败：${errorText(e)}`;
  }
});

async function toggle(event: Event) {
  const input = event.target as HTMLInputElement;
  pendingEnabled.value = input.checked;
  changeError.value = '';
  try {
    await lan.toggle('web', input.checked);
  } catch (e) {
    changeError.value = errorText(e);
    if (!input.getClientRects().length) store.showToast(changeError.value);
  } finally {
    pendingEnabled.value = undefined;
  }
}

async function copy(value: string) {
  try {
    await copyText(value);
    store.showToast('已复制到剪贴板');
  } catch (e) {
    store.showToast('复制失败：' + errorText(e));
  }
}
</script>

<template>
  <section class="website">
    <div class="switch-row">
      <label class="switch-label" for="lan-website">启用局域网网站访问</label>
      <label class="switch">
        <input
          id="lan-website"
          :checked="pendingEnabled ?? lan.enabled"
          :disabled="!lan.loaded || lan.saving"
          type="checkbox"
          role="switch"
          aria-describedby="lan-web-status"
          @change="toggle"
        />
        <span class="track" />
      </label>
    </div>
    <p id="lan-web-status" class="hint" role="status">
      <template v-if="!lan.loaded && lan.loading">正在读取设置…</template>
      <template v-else-if="pendingEnabled !== undefined">{{ pendingEnabled ? '正在开启…' : '正在关闭…' }}</template>
      <template v-else-if="!lan.enabled && !lan.keys.length">开启后会自动创建连接密钥，供局域网内的设备通过浏览器访问本机素材库。</template>
      <template v-else>局域网内的设备可凭连接密钥在浏览器中访问本机素材库。</template>
    </p>
    <p v-if="changeError || (!lan.loaded && lan.error)" class="field-error" role="alert">{{ changeError || lan.error }}</p>
    <p v-else-if="lan.enabled && !lan.activePort" class="field-error" role="alert">{{ lan.webError || '网站尚未启动，请检查连接密钥和网站端口。' }}</p>
    <div v-if="lan.enabled && lan.activePort" class="lan-detail">
      <div class="field column">
        <span class="field-label">访问地址列表</span>
        <ul class="addrs">
          <li v-for="ip in addresses" :key="ip">
            <a :href="`http://${ip}:${lan.activePort}`" target="_blank" rel="noreferrer">http://{{ ip }}:{{ lan.activePort }}</a>
            <button class="icon-btn" title="复制地址" @click="copy(`http://${ip}:${lan.activePort}`)">
              <Icon name="copy" :size="13" />
            </button>
          </li>
          <li v-if="addresses.length === 0" class="hint">{{ addressError || '未检测到局域网 IPv4 地址，请检查本机网络连接。' }}</li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style src="./settings-shared.css"></style>

<style scoped>
.website {
  border-top: 1px solid var(--border);
  padding-top: 12px;
}
.switch-row {
  align-items: center;
}
.switch-label,
.switch {
  cursor: pointer;
}
.switch input:disabled {
  cursor: default;
}
.lan-detail {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-top: 4px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}

.addrs {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.addrs li {
  display: flex;
  align-items: center;
  gap: 4px;
}

.addrs a {
  color: var(--accent);
  text-decoration: none;
  overflow-wrap: anywhere;
}
</style>
