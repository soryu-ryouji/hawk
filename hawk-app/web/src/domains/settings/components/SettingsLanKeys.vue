<script setup lang="ts">
// 连接密钥：局域网 Web 与 Peer 共用的唯一密钥列表。创建按钮打开输入弹窗；
// 每行右侧二维码图标打开二维码弹窗。密钥明文由本机 admin 管理面返回。
import { computed, onMounted, ref } from 'vue';
import { shell } from '@/shared/lib/platform';
import { errorText } from '@/shared/lib/storeUtil';
import { useLanSettingsStore, type LanAccessKey, type LanKeyInfo } from '../lanSettings';
import Icon from '@/shared/ui/Icon.vue';
import ConfirmDialog from '@/shared/ui/ConfirmDialog.vue';
import LanKeyDialog from './LanKeyDialog.vue';

const lan = useLanSettingsStore();
const addresses = ref<string[]>([]);
const error = ref('');
const busyId = ref<string | null>(null);
const dialog = ref<{ existing: LanAccessKey | null } | null>(null);
/** 待删除的密钥（null = 未打开确认框） */
const pendingRemove = ref<LanKeyInfo | null>(null);

const urls = computed(() => (lan.activePeerPort ? addresses.value.map((addr) => 'http://' + addr + ':' + lan.activePeerPort) : []));
const keys = computed(() => [...lan.keys].sort((a, b) => b.created_at_ms - a.created_at_ms));
const defaultName = computed(() => '连接密钥 ' + (lan.keys.length + 1));

onMounted(async () => {
  await lan.load();
  try {
    addresses.value = await shell.lanAddresses();
  } catch (e) {
    error.value = '读取本机地址失败：' + errorText(e);
  }
});

function openCreate(): void {
  error.value = '';
  dialog.value = { existing: null };
}

async function openView(key: LanKeyInfo): Promise<void> {
  if (busyId.value) return;
  busyId.value = key.id;
  error.value = '';
  try {
    const existing = await shell.lanGetKey(key.id);
    if (lan.keys.some((entry) => entry.id === existing.id)) {
      dialog.value = { existing };
    }
  } catch (e) {
    error.value = '读取密钥失败：' + errorText(e);
  } finally {
    busyId.value = null;
  }
}

function removeKey(key: LanKeyInfo): void {
  error.value = '';
  pendingRemove.value = key;
}

async function confirmRemoveKey(): Promise<void> {
  const key = pendingRemove.value;
  pendingRemove.value = null;
  if (!key) {
    return;
  }
  busyId.value = key.id;
  error.value = '';
  const ok = await lan.removeDeviceKey(key.id);
  busyId.value = null;
  if (!ok) {
    error.value = lan.error ?? '删除密钥失败';
  }
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
</script>

<template>
  <section class="keys">
    <div class="keys-head">
      <h3 class="section-title">连接密钥</h3>
      <button class="create-btn" :disabled="!!busyId" @click="openCreate">创建密钥</button>
    </div>

    <p v-if="error" class="error">{{ error }}</p>
    <div v-if="keys.length === 0" class="empty-state">暂无连接密钥</div>

    <div v-else class="key-list">
      <div v-for="key in keys" :key="key.id" class="key-row">
        <span class="key-icon"><Icon name="key" :size="16" /></span>
        <div class="key-main">
          <div class="key-name">
            {{ key.label }}
            <span v-if="key.library_name" class="lib">（{{ key.library_name }}）</span>
          </div>
          <div class="key-meta">
            <span>{{ formatDate(key.created_at_ms) }}</span>
            <span v-if="key.url"> · {{ key.url }}</span>
          </div>
        </div>
        <div class="row-actions">
          <button class="icon-btn" title="显示二维码" :disabled="!!busyId" @click="openView(key)">
            <Icon name="qrcode" :size="15" />
          </button>
          <button class="icon-btn" title="删除密钥" :disabled="!!busyId" @click="removeKey(key)">
            <Icon name="trash" :size="13" />
          </button>
        </div>
      </div>
    </div>

    <LanKeyDialog v-if="dialog" :existing="dialog.existing" :default-name="defaultName" :urls="urls" :library-id="lan.targetLibraryId" @close="dialog = null" />

    <ConfirmDialog
      v-if="pendingRemove"
      title="删除连接密钥？"
      :description="`「${pendingRemove.label}」将被删除，使用该密钥的设备将立即失去访问。`"
      confirm-text="删除密钥"
      danger
      @confirm="confirmRemoveKey"
      @cancel="pendingRemove = null"
    />
  </section>
</template>

<style src="./settings-shared.css"></style>

<style scoped>
.keys {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.keys-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.create-btn {
  flex: none;
  padding: 5px 10px;
  font-size: 12px;
}
.key-list {
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-2);
}
.key-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-top: 1px solid var(--border);
}
.key-row:first-child {
  border-top: none;
}
@media (hover: hover) {
  .key-row:hover {
    background: var(--bg-3);
  }
}
.key-icon {
  display: flex;
  flex: none;
  color: var(--fg-1);
}
.key-main {
  flex: 1;
  min-width: 0;
}
.key-name {
  overflow: hidden;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lib,
.key-meta {
  color: var(--fg-1);
}
.key-meta {
  margin-top: 2px;
  font-size: 11px;
  overflow-wrap: anywhere;
}
.row-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.row-actions .icon-btn {
  width: 26px;
  height: 26px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--fg-1);
}
@media (hover: hover) {
  .row-actions .icon-btn:hover {
    border-color: var(--border);
    background: var(--bg-3);
    color: var(--fg-0);
  }
}
.row-actions .icon-btn:disabled {
  opacity: 0.4;
}
.empty-state {
  padding: 16px;
  border: 1px dashed var(--border);
  border-radius: 8px;
  color: var(--fg-1);
  font-size: 12px;
  text-align: center;
}
.error {
  margin: 0;
  color: var(--danger);
  font-size: 12px;
}
</style>
