<script setup lang="ts">
// 已配对设备：本机保存的连接 profile（出站方向），可连接或忘记。入站授权统一在「连接密钥」管理。
import { computed, onMounted, ref } from 'vue';
import { useLanStore } from '@/domains/lan';
import { useConnectionLabel } from '@/shared/connection';
import Icon from '@/shared/ui/Icon.vue';
import ConfirmDialog from '@/shared/ui/ConfirmDialog.vue';
import type { LanPeerProfile } from '@/shared/types';

interface DeviceRow {
  id: string;
  name: string;
  library_name: string;
  url: string;
  profile: LanPeerProfile;
  current: boolean;
}

const lanStore = useLanStore();
const connection = useConnectionLabel();
const devicesOpen = ref(false);
const busyId = ref<string | null>(null);
const error = ref('');
const notice = ref('');
/** 待忘记的设备（null = 未打开确认框） */
const pendingForget = ref<DeviceRow | null>(null);

const devices = computed<DeviceRow[]>(() =>
  lanStore.saved
    .map((profile) => ({
      id: profile.id,
      name: profile.name,
      library_name: profile.library_name,
      url: profile.url,
      profile,
      current: connection.isLan.value && connection.peerId.value === profile.id,
    }))
    .sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name)),
);

async function refresh(): Promise<void> {
  await lanStore.refreshSaved();
}

onMounted(() => {
  void refresh();
});

function toggleDevices(): void {
  devicesOpen.value = !devicesOpen.value;
  if (devicesOpen.value) {
    void refresh();
  }
}

function removeDevice(device: DeviceRow): void {
  error.value = '';
  pendingForget.value = device;
}

async function confirmForgetDevice(): Promise<void> {
  const device = pendingForget.value;
  pendingForget.value = null;
  if (!device) {
    return;
  }
  busyId.value = device.id;
  error.value = '';
  await lanStore.forget(device.profile.id);
  busyId.value = null;
  notice.value = '已忘记设备';
  window.setTimeout(() => (notice.value = ''), 3000);
}

async function connectDevice(device: DeviceRow): Promise<void> {
  if (device.current) {
    return;
  }
  busyId.value = device.id;
  error.value = '';
  const ok = await lanStore.connect(device.profile.id);
  busyId.value = null;
  if (!ok) {
    error.value = lanStore.error ?? '连接失败';
  }
}
</script>

<template>
  <section class="devices">
    <button class="devices-head" type="button" @click="toggleDevices">
      <span class="devices-title">已配对设备</span>
      <span class="devices-summary">{{ devices.length }} 台</span>
      <Icon name="chevronDown" :size="14" :class="['devices-chevron', { open: devicesOpen }]" />
    </button>

    <div v-if="devicesOpen" class="devices-body">
      <div v-if="devices.length === 0" class="empty-state">暂无已配对设备</div>
      <div v-for="device in devices" :key="device.id" class="device-row">
        <div class="device-main">
          <div class="device-name">
            {{ device.name }}
            <span v-if="device.library_name" class="lib">（{{ device.library_name }}）</span>
            <span v-if="device.current" class="badge current">已连接</span>
          </div>
          <div class="device-meta">
            <span v-if="device.url">{{ device.url }}</span>
          </div>
        </div>
        <div class="row-actions">
          <button v-if="!device.current" :disabled="busyId !== null" @click="connectDevice(device)">
            {{ busyId === device.id ? '连接中…' : '连接' }}
          </button>
          <button class="icon-btn" title="忘记设备" :disabled="busyId !== null" @click="removeDevice(device)">
            <Icon name="trash" :size="13" />
          </button>
        </div>
      </div>

      <p v-if="notice" class="ok">{{ notice }}</p>
      <p v-if="error" class="error">{{ error }}</p>
    </div>

    <ConfirmDialog
      v-if="pendingForget"
      title="忘记设备？"
      :description="`停止与「${pendingForget.name}」的连接，并从已配对设备中移除。`"
      confirm-text="忘记设备"
      danger
      @confirm="confirmForgetDevice"
      @cancel="pendingForget = null"
    />
  </section>
</template>
<style src="./settings-shared.css"></style>

<style scoped>
.devices {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.devices-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 4px 0;
  border: none;
  background: transparent;
  color: var(--fg-1);
  text-align: left;
}
.devices-title {
  font-size: 12px;
  font-weight: 600;
}
.devices-summary {
  color: var(--fg-1);
  font-size: 11px;
}
.devices-chevron {
  margin-left: auto;
  transition: transform 120ms ease;
}
.devices-chevron.open {
  transform: rotate(180deg);
}
.devices-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.device-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 0;
  border-bottom: 1px solid var(--border);
}
.device-row:last-of-type {
  border-bottom: none;
}
.device-main {
  min-width: 0;
}
.device-name {
  overflow: hidden;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lib,
.device-meta {
  color: var(--fg-1);
}
.device-meta {
  margin-top: 2px;
  font-size: 11px;
  overflow-wrap: anywhere;
}
.badge {
  margin-left: 6px;
  padding: 0 5px;
  border: 1px solid var(--accent);
  border-radius: 3px;
  color: var(--accent);
  font-size: 10px;
  font-weight: 400;
}
.row-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: none;
}
.row-actions button {
  padding: 4px 9px;
  font-size: 12px;
}
.empty-state {
  padding: 8px 0;
  color: var(--fg-1);
  font-size: 12px;
}
.ok {
  color: var(--accent);
  font-size: 12px;
}
.error {
  color: var(--danger);
  font-size: 12px;
}
</style>
