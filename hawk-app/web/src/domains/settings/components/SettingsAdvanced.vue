<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { shell } from '@/shared/lib/platform';
import { errorText } from '@/shared/lib/storeUtil';
import { useLanSettingsStore } from '../lanSettings';
import SettingsPort from './SettingsPort.vue';

const lan = useLanSettingsStore();
const apiPort = ref<number>();
const apiError = ref('');
const apiSaving = ref(false);

onMounted(async () => {
  void lan.load();
  try {
    apiPort.value = (await shell.getApiPort()).port;
  } catch (e) {
    apiError.value = errorText(e);
  }
});

async function saveApi(port: number) {
  if (port === lan.port || port === lan.peerPort) return '本地 API 端口不能与局域网端口相同';
  apiSaving.value = true;
  try {
    const error = await shell.setApiPort(port);
    if (!error) apiPort.value = port;
    return error;
  } finally {
    apiSaving.value = false;
  }
}

async function saveLan(field: 'port' | 'peer_port', port: number) {
  if (port === apiPort.value) return '局域网端口不能与本地 API 端口相同';
  if (await lan.save({ [field]: port })) return null;
  return lan.error ?? '无法更改局域网端口';
}
</script>

<template>
  <div class="advanced">
    <section class="settings-section">
      <h3 class="settings-section-title">本机服务</h3>
      <div class="settings-group">
        <SettingsPort id="settings-api-port" label="本地 API 端口" :min="1024" :value="apiPort" :busy="lan.saving" :save="saveApi" />
        <p v-if="apiError" role="alert" class="settings-message error">{{ apiError }}</p>
        <p v-else class="settings-message">本地 API 端口在重启 hawk 后生效。</p>
      </div>
    </section>

    <section class="settings-section">
      <h3 class="settings-section-title">局域网</h3>
      <div class="settings-group">
        <SettingsPort
          id="settings-web-port"
          label="局域网网站端口"
          :min="1"
          :value="lan.port"
          :busy="apiSaving || lan.saving"
          :save="(port) => saveLan('port', port)"
        />
        <SettingsPort
          id="settings-peer-port"
          label="hawk-app 直连端口"
          :min="1"
          :value="lan.peerPort"
          :busy="apiSaving || lan.saving"
          :save="(port) => saveLan('peer_port', port)"
        />
        <p v-if="!lan.loaded && lan.error" class="settings-message error" role="alert">{{ lan.error }}</p>
        <p v-if="lan.activePort && lan.activePort !== lan.port" class="settings-message" role="status">
          网站端口 {{ lan.port }} 不可用，当前使用 {{ lan.activePort }}。
        </p>
        <p v-if="lan.activePeerPort && lan.activePeerPort !== lan.peerPort" class="settings-message" role="status">
          直连端口 {{ lan.peerPort }} 不可用，当前使用 {{ lan.activePeerPort }}。
        </p>
        <p v-if="lan.enabled && lan.webError" class="settings-message error" role="alert">{{ lan.webError }}</p>
        <p v-if="lan.peerError" class="settings-message error" role="alert">{{ lan.peerError }}</p>
      </div>
    </section>
    <p class="hint">按回车或离开输入框自动保存，按 Esc 撤销。局域网端口立即生效。</p>
  </div>
</template>

<style src="./settings-shared.css"></style>

<style scoped>
.advanced {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding-top: 2px;
}
</style>
