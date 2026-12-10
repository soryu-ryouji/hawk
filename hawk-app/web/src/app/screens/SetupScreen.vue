<script setup lang="ts">
// 引导页：打开本地库，或从在线/最近连接的设备恢复局域网浏览。
import { computed, onMounted, ref } from 'vue';
import { LanConnectDialog, useLanStore } from '@/domains/lan';
import { hasShell, shell } from '@/shared/lib/platform';
import Icon from '@/shared/ui/Icon.vue';
import type { LanPeer } from '@/shared/types';

const emit = defineEmits<{ selected: [] }>();
const lan = useLanStore();
const busy = ref(false);
const dialogOpen = ref(false);
const manualError = ref('');
const scanRequested = ref(false);

const onlinePeers = computed(() =>
  lan.discovered.map((peer) => ({ peer, saved: lan.saved.some((profile) => profile.id === peer.id) })).sort((a, b) => a.peer.name.localeCompare(b.peer.name)),
);
const recentPeers = computed(() => lan.saved.filter((profile) => !lan.discovered.some((peer) => peer.id === profile.id)));
const manualBusy = computed(() => lan.connectingId === 'manual');

onMounted(() => {
  if (hasShell) {
    void refreshDevices();
  }
});

async function refreshDevices(): Promise<void> {
  scanRequested.value = true;
  await Promise.all([lan.refreshSaved(), lan.scan()]);
}

function openManual(): void {
  manualError.value = '';
  lan.error = null;
  dialogOpen.value = true;
}

async function connectManual(input: { url: string; accessKey: string }): Promise<void> {
  manualError.value = '';
  const ok = await lan.connectWithKey(input.url, input.accessKey);
  if (ok) {
    dialogOpen.value = false;
    emit('selected');
  } else {
    manualError.value = lan.error ?? '连接失败';
  }
}

async function connectOnline(peer: LanPeer, saved: boolean): Promise<void> {
  const ok = saved ? await lan.connect(peer.id) : await lan.pair(peer);
  if (ok) {
    emit('selected');
  }
}

async function connectSaved(peerId: string): Promise<void> {
  if (await lan.connect(peerId)) {
    emit('selected');
  }
}

async function openLibrary(): Promise<void> {
  if (!hasShell) {
    return;
  }
  busy.value = true;
  try {
    // 选定后主进程拉起新 server；本页切启动屏，就绪经 server-started 事件进入主界面
    if (await shell.selectLibrary()) {
      emit('selected');
    }
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="setup">
    <div class="setup-content">
      <!-- 动态绑定避免 vite 按模块解析；icon.png 来自 publicDir（build/） -->
      <img class="logo" :src="'./icon.png'" alt="hawk" />
      <div class="primary-actions">
        <button class="open primary" :disabled="busy || lan.connectingId !== null" @click="openLibrary">打开资源文件夹</button>
        <button v-if="hasShell" class="open" :disabled="busy || lan.connectingId !== null" @click="openManual">连接局域网设备</button>
      </div>

      <section v-if="hasShell" class="device-panel" aria-label="局域网设备">
        <header class="panel-head">
          <h2>局域网设备</h2>
          <button class="refresh" type="button" title="刷新设备列表" aria-label="刷新设备列表" :disabled="lan.scanning || busy" @click="refreshDevices">
            <Icon name="refresh" :size="15" :class="{ spinning: lan.scanning }" />
          </button>
        </header>

        <p v-if="lan.error" class="error" role="alert">{{ lan.error }}</p>

        <div v-if="onlinePeers.length || recentPeers.length" class="device-list">
          <section v-if="onlinePeers.length" class="device-group">
            <h3>在线设备</h3>
            <div v-for="row in onlinePeers" :key="row.peer.id" class="device-row">
              <span class="device-icon online"><Icon name="globe" :size="17" /></span>
              <div class="device-main">
                <div class="device-name">
                  {{ row.peer.name }}
                  <span v-if="row.peer.library_name" class="library-name">· {{ row.peer.library_name }}</span>
                </div>
                <div class="device-url">{{ row.peer.url }}</div>
              </div>
              <button class="connect" type="button" :disabled="busy || lan.connectingId !== null" @click="connectOnline(row.peer, row.saved)">
                {{ lan.connectingId === row.peer.id ? (row.saved ? '连接中…' : '等待确认…') : row.saved ? '连接' : '配对' }}
              </button>
            </div>
          </section>

          <section v-if="recentPeers.length" class="device-group">
            <h3>最近连接</h3>
            <div v-for="peer in recentPeers" :key="peer.id" class="device-row">
              <span class="device-icon"><Icon name="library" :size="17" /></span>
              <div class="device-main">
                <div class="device-name">
                  {{ peer.name }}
                  <span v-if="peer.library_name" class="library-name">· {{ peer.library_name }}</span>
                </div>
                <div class="device-url">{{ peer.url }}</div>
              </div>
              <button class="connect" type="button" :disabled="busy || lan.connectingId !== null" @click="connectSaved(peer.id)">
                {{ lan.connectingId === peer.id ? '连接中…' : '连接' }}
              </button>
            </div>
          </section>
        </div>

        <div v-else-if="lan.scanning" class="empty"><Icon name="refresh" :size="15" class="spinning" />正在查找局域网设备…</div>
        <div v-else-if="scanRequested" class="empty">暂未发现局域网设备</div>
      </section>
    </div>

    <LanConnectDialog v-if="dialogOpen" :busy="manualBusy" :error="manualError" @connect="connectManual" @cancel="dialogOpen = false" />
  </div>
</template>

<style scoped>
.setup {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 24px;
}

.setup-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 24px;
  width: min(520px, 100%);
  margin: auto;
}

.logo {
  width: 108px;
  height: 108px;
  border-radius: 25px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.2);
}

.primary-actions {
  display: flex;
  justify-content: center;
  gap: 10px;
  width: 100%;
}

.open {
  min-width: 164px;
  padding: 10px 20px;
  border-radius: 8px;
  font-size: 14px;
}

.open.primary {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}

.device-panel {
  width: 100%;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 13px;
  background: var(--bg-1);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.12);
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 50px;
  padding: 0 12px 0 18px;
  border-bottom: 1px solid var(--border);
}

.panel-head h2 {
  font-size: 14px;
  font-weight: 600;
}

.refresh {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--fg-1);
}

.device-list {
  max-height: 310px;
  overflow-y: auto;
  padding: 4px 8px 8px;
}

.device-group + .device-group {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--border);
}

.device-group h3 {
  padding: 9px 10px 6px;
  color: var(--fg-1);
  font-size: 12px;
  font-weight: 500;
}

.device-row {
  display: flex;
  align-items: center;
  gap: 11px;
  min-height: 60px;
  padding: 9px 10px;
  border-radius: 8px;
}

@media (hover: hover) {
  .device-row:hover {
    background: var(--bg-2);
  }
}

.device-icon {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: 9px;
  background: var(--bg-3);
  color: var(--fg-1);
}

.device-icon.online {
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
}

.device-main {
  min-width: 0;
  flex: 1;
}

.device-name {
  overflow: hidden;
  font-size: 13px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.library-name {
  color: var(--fg-1);
  font-weight: 400;
}

.device-url {
  margin-top: 4px;
  overflow: hidden;
  color: var(--fg-1);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.connect {
  min-width: 66px;
  flex: none;
  padding: 6px 11px;
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  border-radius: 7px;
  background: color-mix(in srgb, var(--accent) 9%, transparent);
  color: var(--accent);
  font-size: 12px;
}

.empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 76px;
  padding: 18px;
  color: var(--fg-1);
  font-size: 13px;
}

.error {
  margin: 12px 14px 2px;
  padding: 9px 11px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--danger) 9%, transparent);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.5;
  user-select: text;
}

.spinning {
  animation: spin 900ms linear infinite;
}

button:disabled {
  cursor: default;
  opacity: 0.5;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 520px) {
  .primary-actions {
    flex-direction: column;
  }

  .open {
    width: 100%;
  }
}
</style>
