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
  error.value = lanStore.error ?? '';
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
  <section class="settings-group">
    <button class="devices-head" type="button" :aria-expanded="devicesOpen" @click="toggleDevices">
      <span class="pref-title">已配对设备</span>
      <span class="hint">{{ devices.length }} 台</span>
      <Icon name="chevronDown" :size="14" :class="['devices-chevron', { open: devicesOpen }]" />
    </button>

    <div v-if="devicesOpen" class="saved-list">
      <div v-if="devices.length === 0" class="settings-message">暂无已配对设备</div>
      <div v-for="device in devices" :key="device.id" class="saved-row">
        <div class="saved-name">
          <div>
            {{ device.name }}
            <span v-if="device.library_name" class="hint">（{{ device.library_name }}）</span>
            <span v-if="device.current" class="pref-connected">已连接</span>
          </div>
          <div v-if="device.url" class="hint">{{ device.url }}</div>
        </div>
        <div class="row-actions">
          <button class="pref-action" v-if="!device.current" :disabled="busyId !== null" @click="connectDevice(device)">
            {{ busyId === device.id ? '连接中…' : '连接' }}
          </button>
          <button class="icon-btn" title="忘记设备" :disabled="busyId !== null" @click="removeDevice(device)">
            <Icon name="trash" :size="13" />
          </button>
        </div>
      </div>

      <p v-if="error" class="settings-message error" role="alert">{{ error }}</p>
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
<style scoped>
.devices-head {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 48px;
  border: none;
  padding: 0;
  background: none;
}
.devices-chevron {
  margin-left: auto;
  color: var(--fg-1);
  transition: transform 0.15s;
}
.devices-chevron.open {
  transform: rotate(180deg);
}
</style>
