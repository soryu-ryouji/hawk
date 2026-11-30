<script setup lang="ts">
// 局域网网站访问：开关与访问地址。访问密钥统一由「连接密钥」管理，这里不再维护第二份列表。
import { computed, onMounted, ref } from 'vue';
import { useClipboard } from '@vueuse/core';
import { errorText } from '@/shared/lib/storeUtil';
import { useLibraryStore } from '@/domains/library';
import { shell } from '@/shared/lib/platform';
import Icon from '@/shared/ui/Icon.vue';
import { useLanSettingsStore } from '../lanSettings';

const store = useLibraryStore();
const lan = useLanSettingsStore();
const error = defineModel<string | null>('error', { default: null });
const props = defineProps<{ embedded?: boolean }>();

const addresses = ref<string[]>([]);
const notice = ref('');
const { copy: copyText } = useClipboard({ legacy: true });

onMounted(async () => {
  await lan.load();
  error.value = lan.error;
  try {
    addresses.value = await shell.lanAddresses();
  } catch (e) {
    error.value = `读取本机地址失败：${errorText(e)}`;
  }
});

const portValid = computed(() => lan.portValid);

function copy(value: string): void {
  void copyText(value);
  store.showToast('已复制到剪贴板');
}

async function save(): Promise<boolean> {
  notice.value = '';
  const ok = await lan.save();
  error.value = lan.error;
  if (ok) {
    notice.value = '网站设置已保存';
    window.setTimeout(() => {
      if (notice.value === '网站设置已保存') {
        notice.value = '';
      }
    }, 3000);
  }
  return ok;
}

function busy(): boolean {
  return lan.loading || lan.saving;
}

defineExpose({ save, busy });
</script>

<template>
  <div class="pane" :class="{ embedded: props.embedded }">
    <div class="switch-row">
      <div class="switch-label">启用局域网网站访问</div>
      <label class="switch" title="启用局域网网站访问">
        <input v-model="lan.enabled" type="checkbox" />
        <span class="track" />
      </label>
    </div>

    <p v-if="notice" class="settings-message ok">{{ notice }}</p>
    <div v-if="lan.loading" class="hint">读取设置中…</div>
    <template v-else>
      <div v-show="lan.enabled" class="lan-detail">
        <div class="field column">
          <span class="field-label">访问地址列表</span>
          <ul class="addrs">
            <li v-for="ip in addresses" :key="ip">
              <a :href="portValid ? `http://${ip}:${lan.port}` : undefined" target="_blank" rel="noreferrer">http://{{ ip }}:{{ lan.port }}</a>
              <button class="icon-btn" :disabled="!portValid" title="复制地址" @click="copy(`http://${ip}:${lan.port}`)">
                <Icon name="copy" :size="13" />
              </button>
            </li>
            <li v-if="addresses.length === 0" class="hint">未检测到局域网 IPv4 地址（检查本机网络连接）</li>
          </ul>
        </div>
        <p class="hint">访问密钥统一在「连接密钥」中创建、查看二维码或删除。</p>
      </div>
    </template>
  </div>
</template>

<style src="./settings-shared.css"></style>

<style scoped>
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
