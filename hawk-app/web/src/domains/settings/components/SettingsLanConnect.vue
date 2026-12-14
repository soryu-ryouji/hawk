<script setup lang="ts">
// 局域网互联（仅 Electron）：手动地址+密钥连接，或扫描同网段设备后申请配对。
// 局域网访问统一可读写；token 由主进程保存，本组件只见设备展示信息。
import { computed, onMounted, ref, watch } from 'vue';
import { useLanStore } from '@/domains/lan';
import { useLanSettingsStore } from '../lanSettings';
import { ipcMessage, useConnectionLabel } from '@/shared/connection';
import { shell } from '@/shared/lib/platform';
import Icon from '@/shared/ui/Icon.vue';
import type { LanPeer } from '@/shared/types';

const store = useLanStore();
const lanSettings = useLanSettingsStore();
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
    // 本机密钥由本地管理员的「连接密钥」面板加载，远程浏览只看已保存的连接。
    const paired = store.saved.some((saved) => saved.id === peer.id) || (!isLanConnected.value && lanSettings.peerKeys.some((key) => key.peer_id === peer.id));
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
  <div class="lan-connect">
    <div class="section-head">
      <h3 class="lan-connect-title">连接其他设备</h3>
      <div class="status-actions">
        <button v-if="isLanConnected" class="action-btn" :disabled="testingSpeed || store.scanning" @click="testSpeed">
          {{ testingSpeed ? '测速中…' : speedMs === null ? '测速' : speedMs + ' ms' }}
        </button>
        <button class="action-btn" :disabled="store.scanning" @click="scan">
          <Icon name="refresh" :size="12" />
          {{ store.scanning ? '扫描中…' : '扫描局域网' }}
        </button>
      </div>
    </div>

    <div v-if="currentPeer" class="current-peer">
      <div class="peer-main">
        <div class="peer-name">
          {{ currentPeer.name }}
          <span class="lib">（{{ currentPeer.library_name }}）</span>
          <span class="current-badge">已连接</span>
        </div>
        <div class="peer-meta">{{ currentPeer.url }}</div>
      </div>
      <button :disabled="store.connectingId !== null" @click="connection.disconnect()">断开</button>
    </div>

    <div class="connect-box">
      <input v-model="url" placeholder="地址，例如 100.64.0.2:27375" autocomplete="off" spellcheck="false" />
      <input v-model="accessKey" type="password" placeholder="目标设备的访问密钥" autocomplete="off" spellcheck="false" />
      <div class="connect-actions">
        <button class="secondary" :disabled="!url.trim() || store.connectingId !== null" @click="requestPairByAddress">
          {{ store.connectingId ? '处理中…' : '没有密钥，申请授权' }}
        </button>
        <button class="primary" :disabled="!url.trim() || !accessKey.trim() || store.connectingId !== null" @click="connectWithKey">
          {{ store.connectingId === 'manual' ? '连接中…' : '连接' }}
        </button>
      </div>
    </div>

    <div v-if="store.error" class="error">{{ store.error }}</div>
    <div v-if="savedMessage" class="ok">{{ savedMessage }}</div>

    <div v-if="visibleDiscovered.length > 0" class="group">
      <div class="group-title">发现的设备</div>
      <div v-for="peer in visibleDiscovered" :key="peer.id" class="peer-row">
        <div class="peer-main">
          <div class="peer-name">
            {{ peer.name }}
            <span class="lib">（{{ peer.library_name }}）</span>
          </div>
          <div class="peer-meta">{{ peer.url }}</div>
        </div>
        <button class="primary" :disabled="store.connectingId !== null" @click="requestPair(peer)">
          {{ store.connectingId === peer.id ? '等待对方确认…' : '申请配对' }}
        </button>
      </div>
    </div>
    <div v-else-if="hasScanned && !store.scanning" class="empty-state">未发现其他设备</div>
  </div>
</template>

<style src="./settings-shared.css"></style>

<style scoped>
.lan-connect {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.current-peer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  border: 1px solid var(--accent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 7%, transparent);
}

.current-peer button {
  flex: none;
  font-size: 12px;
  padding: 4px 10px;
}

.section-head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 32px;
}

.lan-connect-title {
  flex: 1;
  margin: 0;
  color: var(--fg-1);
  font-size: 12px;
  font-weight: 600;
}

.status-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.action-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  font-size: 12px;
  white-space: nowrap;
}

.error {
  color: var(--danger);
  font-size: 12px;
  white-space: pre-wrap;
}
.ok {
  color: var(--accent);
  font-size: 12px;
}
.empty-state {
  padding: 12px;
  border: 1px dashed var(--border);
  border-radius: 7px;
  color: var(--fg-1);
  font-size: 12px;
  line-height: 1.5;
}
.group {
  display: flex;
  flex-direction: column;
}
.group-title {
  padding: 4px 0 3px;
  color: var(--fg-1);
  font-size: 11px;
  font-weight: 600;
}
.peer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px solid var(--border);
}
.peer-row:last-child {
  border-bottom: none;
}
.peer-main {
  min-width: 0;
}
.peer-name {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lib {
  color: var(--fg-1);
}
.peer-meta {
  margin-top: 2px;
  color: var(--fg-1);
  font-family: monospace;
  font-size: 11px;
  overflow-wrap: anywhere;
}
.current-badge {
  margin-left: 6px;
  padding: 0 5px;
  border: 1px solid var(--border);
  border-radius: 3px;
  color: var(--fg-1);
  font-family: inherit;
  font-size: 10px;
  font-weight: 400;
}
.row-actions {
  display: flex;
  gap: 5px;
  flex: none;
}
.peer-row button {
  font-size: 12px;
  padding: 5px 10px;
}
.connect-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-2);
}
.connect-box input {
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-1);
}
.connect-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.connect-actions button {
  padding: 5px 12px;
  font-size: 12px;
}
.connect-actions .primary {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.connect-actions .primary:disabled {
  opacity: 0.5;
}
.connect-actions .secondary {
  background: transparent;
  color: var(--fg-1);
}
</style>
