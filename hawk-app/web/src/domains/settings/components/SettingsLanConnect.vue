<script setup lang="ts">
// 局域网互联（仅 Electron）：手动地址+密钥连接，或扫描同网段设备后申请配对。
// 局域网访问统一可读写；token 由主进程保存，本组件只见设备展示信息。
import { computed, onMounted, ref, watch } from 'vue';
import { useLanStore } from '@/domains/lan';
import { ipcMessage, useConnectionLabel } from '@/shared/connection';
import { shell } from '@/shared/lib/platform';
import Icon from '@/shared/ui/Icon.vue';
import type { LanPeer } from '@/shared/types';

const store = useLanStore();
const connection = useConnectionLabel();
const savedMessage = ref<string | null>(null);
const url = ref('');
const accessKey = ref('');
const hasScanned = ref(false);
/** 局域网测速（当前实现为 app/info 往返延迟中位数） */
const testingSpeed = ref(false);
const speedMs = ref<number | null>(null);
const isLanConnected = computed(() => connection.isLan.value);
const currentPeer = computed(() => store.saved.find((peer) => peer.id === connection.peerId.value) ?? null);
/** 当前已连接的设备不再出现在发现列表里，避免重复显示和误点申请。 */
const visibleDiscovered = computed(() =>
  store.discovered.filter((peer) => {
    const current = connection.isLan.value && peer.id === connection.peerId.value;
    // 入站授权只允许对方访问本机。是否已能连到对方，以本机保存的出站连接为准。
    const paired = store.saved.some((saved) => saved.id === peer.id);
    return !current && !paired;
  }),
);
// 切换局域网目标后清除上一次测速结果
watch(
  () => connection.peerId.value,
  () => {
    speedMs.value = null;
  },
);

onMounted(() => {
  void store.refreshSaved();
});

async function scan(): Promise<void> {
  hasScanned.value = true;
  await store.scan();
}

async function requestPair(peer: LanPeer): Promise<void> {
  store.error = null;
  const ok = await store.pair(peer);
  if (ok) {
    savedMessage.value = '已连接到 ' + peer.name + '（' + peer.library_name + '）';
    window.setTimeout(() => (savedMessage.value = null), 3000);
  }
}

/** 没有密钥时走目标端现场确认。 */
async function requestPairByAddress(): Promise<void> {
  const target = url.value.trim();
  if (!target) {
    return;
  }
  await requestPair({
    id: `manual-${Date.now()}`,
    name: '局域网设备',
    library_name: '',
    url: target,
    requires_pairing: true,
    target_library_id: '',
  });
  if (!store.error) {
    url.value = '';
    accessKey.value = '';
  }
}

async function connectWithKey(): Promise<void> {
  const target = url.value.trim();
  const key = accessKey.value.trim();
  if (!target || !key) {
    return;
  }
  store.error = null;
  const ok = await store.connectWithKey(target, key);
  if (ok) {
    savedMessage.value = '已使用访问密钥连接';
    url.value = '';
    accessKey.value = '';
    window.setTimeout(() => (savedMessage.value = null), 3000);
  }
}

async function testSpeed(): Promise<void> {
  if (!isLanConnected.value || testingSpeed.value) {
    return;
  }
  testingSpeed.value = true;
  store.error = null;
  try {
    speedMs.value = (await shell.lanSpeedTest()).latency_ms;
  } catch (e) {
    store.error = ipcMessage(e);
  } finally {
    testingSpeed.value = false;
  }
}
</script>

<template>
  <div class="settings-group">
    <div class="pref-row">
      <h3 class="pref-title">连接其他设备</h3>
      <div class="row-actions">
        <button v-if="isLanConnected" class="pref-action" :disabled="testingSpeed || store.scanning" @click="testSpeed">
          {{ testingSpeed ? '测速中…' : speedMs === null ? '测速' : speedMs + ' ms' }}
        </button>
        <button class="pref-action" :disabled="store.scanning" @click="scan">
          <Icon name="refresh" :size="12" />
          {{ store.scanning ? '扫描中…' : '扫描局域网' }}
        </button>
      </div>
    </div>

    <div v-if="currentPeer" class="saved-row">
      <div class="saved-name">
        <div>
          {{ currentPeer.name }}
          <span class="hint">（{{ currentPeer.library_name }}）</span>
          <span class="pref-connected">已连接</span>
        </div>
        <div class="hint">{{ currentPeer.url }}</div>
      </div>
      <button class="pref-action" :disabled="store.connectingId !== null" @click="connection.disconnect()">断开</button>
    </div>

    <div class="connect-box">
      <input class="settings-input" v-model="url" aria-label="设备地址" placeholder="设备地址" autocomplete="off" spellcheck="false" />
      <input class="settings-input" v-model="accessKey" type="password" aria-label="访问密钥" placeholder="访问密钥" autocomplete="off" spellcheck="false" />
      <div class="row-actions">
        <button class="pref-action" :disabled="!url.trim() || store.connectingId !== null" @click="requestPairByAddress">
          {{ store.connectingId ? '处理中…' : '申请授权' }}
        </button>
        <button class="pref-action primary" :disabled="!url.trim() || !accessKey.trim() || store.connectingId !== null" @click="connectWithKey">
          {{ store.connectingId === 'manual' ? '连接中…' : '连接' }}
        </button>
      </div>
    </div>

    <div v-if="store.error" class="settings-message error" role="alert">{{ store.error }}</div>
    <div v-if="savedMessage" class="settings-message" role="status">{{ savedMessage }}</div>

    <div v-if="visibleDiscovered.length > 0" class="saved-list">
      <h4 class="pref-title">发现的设备</h4>
      <div v-for="peer in visibleDiscovered" :key="peer.id" class="saved-row">
        <div class="saved-name">
          <div>
            {{ peer.name }}
            <span class="hint">（{{ peer.library_name }}）</span>
          </div>
          <div class="hint">{{ peer.url }}</div>
        </div>
        <button class="pref-action primary" :disabled="store.connectingId !== null" @click="requestPair(peer)">
          {{ store.connectingId === peer.id ? '等待对方确认…' : '申请配对' }}
        </button>
      </div>
    </div>
    <div v-else-if="hasScanned && !store.scanning" class="settings-message">未发现其他设备</div>
  </div>
</template>

<style scoped>
.connect-box {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
  gap: 8px;
  margin-bottom: 14px;
}
.pref-action {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
@media (max-width: 780px) {
  .connect-box {
    grid-template-columns: minmax(0, 1fr);
  }
  .connect-box .row-actions {
    justify-content: flex-end;
  }
}
</style>
