<script setup lang="ts">
// 存储分区（仅 Electron）：周期重扫、全局缓存目录迁移与索引体检。
// 素材元数据固定使用 .hawk/metadata.db，不再提供 TOML/SQLite 双模式切换。
// 缓存迁移为整体搬迁（先复制后删除），期间 server 重启（前端经 serverRestarting 切启动屏）。
import { computed, onMounted, ref, watch } from 'vue';
import { useConnectionLabel, ipcMessage } from '@/shared/connection';
import { formatSize } from '@/shared/lib/format';
import { shell } from '@/shared/lib/platform';
import { useLibraryStore } from '@/domains/library';
import { cleanupIndex, setPeriodicRescan } from '@/domains/library';
import DuplicateManager from './DuplicateManager.vue';

const store = useLibraryStore();
/** 当前连接是否 admin（远程浏览时隐藏库侧配置：只读 token 调管理端点只会 403） */
const isAdmin = computed(() => store.role === 'admin');

const { isLan, peerId } = useConnectionLabel();
import { clearMetadataCache, setMetadataEnabled } from '@/shared/api/metadata-cache';
const remote = ref<Awaited<ReturnType<typeof shell.remoteCache>>>();
const remoteBusy = ref(false);
const remoteError = ref('');
const limit = ref(20);
const confirmClear = ref(false);
let revision = 0;
async function cache(request: Parameters<typeof shell.remoteCache>[0]) {
  const version = ++revision;
  remoteBusy.value = true;
  remoteError.value = '';
  confirmClear.value = false;
  try {
    const status = await shell.remoteCache(request);
    if (version !== revision) return;
    if (request.action === 'configure') setMetadataEnabled(status.enabled);
    if (request.action === 'clear' || !status.enabled) await clearMetadataCache(true);
    remote.value = status;
    limit.value = status.limitGB;
  } catch (err) {
    if (version === revision) remoteError.value = ipcMessage(err);
  } finally {
    if (version === revision) remoteBusy.value = false;
  }
}
watch(
  [isLan, peerId],
  () => {
    ++revision;
    remote.value = undefined;
    if (isLan.value) void cache({ action: 'status' });
  },
  { immediate: true },
);

const current = ref('');
const error = ref('');
/** 迁移确认中的待选目录（确认对话框显示） */
const pending = ref<string | null>(null);
const busy = ref(false);
/** 迁移完成提示（从启动屏恢复回主界面后仍可见） */
const done = ref(false);
/** 重复图片管理弹窗（独立于设置面板内容的模态框） */
const showDuplicates = ref(false);

onMounted(() => {
  void shell.getCacheDir().then((d) => {
    current.value = d.current;
  });
});

async function pick() {
  const dir = await shell.pickCacheDir();
  if (dir) {
    error.value = '';
    done.value = false;
    pending.value = dir;
  }
}

async function confirmMigrate() {
  if (!pending.value) {
    return;
  }
  busy.value = true;
  error.value = '';
  const target = pending.value;
  pending.value = null;
  const failed = await shell.changeCacheDir(target);
  // 迁移期间主界面被切走（启动屏），恢复后本组件重新挂载——若未重新挂载则更新状态
  busy.value = false;
  if (failed) {
    error.value = failed;
  } else {
    current.value = target;
    done.value = true;
  }
}

// ---- 周期兜底重扫（库级设置，写 .hawk/config.toml 的 [scan]）----
const periodicRescan = computed(() => store.library?.scan?.periodic ?? true);
async function onPeriodicRescan(e: Event) {
  await setPeriodicRescan((e.target as HTMLInputElement).checked);
}

/** 索引体检按钮状态（结果 toast 由 store 展示） */
const cleaning = ref(false);

async function runCleanup() {
  cleaning.value = true;
  try {
    await cleanupIndex();
  } finally {
    cleaning.value = false;
  }
}
</script>

<template>
  <div class="pane">
    <section v-if="isLan" class="settings-group" :aria-busy="remoteBusy">
      <h3 class="pref-title">远程素材库缓存</h3>
      <template v-if="remote">
        <label class="pref-check">
          <input type="checkbox" :checked="remote.enabled" :disabled="remoteBusy" @click.prevent="cache({ action: 'configure', enabled: !remote.enabled })" />
          在本机缓存远程素材
        </label>
        <div class="pref-row">
          <span class="cache-path">{{ remote.directory }}</span>
          <button class="pref-action" :disabled="remoteBusy" aria-label="更改远程缓存目录" @click="cache({ action: 'choose' })">更改…</button>
        </div>
        <form class="pref-row" @submit.prevent="cache({ action: 'configure', limitGB: limit })">
          <label class="pref-label"
            >空间上限 <input v-model.number="limit" class="cache-limit" type="number" min="1" step="1" required :disabled="remoteBusy" /> GB</label
          >
          <button class="pref-action" :disabled="remoteBusy || limit === remote.limitGB">应用</button>
        </form>
        <div class="pref-row">
          <span class="pref-label">已用 {{ formatSize(remote.bytes) }}</span>
          <button class="pref-action" :disabled="remoteBusy" @click="confirmClear = true">清理缓存…</button>
        </div>
        <p class="cache-path">空间不足时优先清理最久未使用的文件。右键素材选择「始终保留在此设备」可避免自动清理。</p>
        <div v-if="confirmClear" class="migrate-confirm">
          <p>清理本机缓存？远程原文件不受影响，下次使用时可能需要重新下载。</p>
          <div class="actions-left">
            <button class="danger" @click="cache({ action: 'clear' })">确认清理</button>
            <button class="pref-action" @click="confirmClear = false">取消</button>
          </div>
        </div>
      </template>
      <p v-if="remoteError" class="settings-message error" role="alert">{{ remoteError }}</p>
      <button v-if="!remote && !remoteBusy" class="pref-action" @click="cache({ action: 'status' })">重新读取</button>
    </section>
    <section class="settings-group">
      <div class="pref-row">
        <div class="cache-location">
          <h3 class="pref-title">缓存目录</h3>
          <span class="cache-path">{{ current || '…' }}</span>
        </div>
        <button class="pref-action" aria-label="更改缓存目录" :disabled="busy" @click="pick">更改…</button>
      </div>
      <p v-if="error" class="settings-message error" role="alert">{{ error }}</p>
      <p v-if="done" class="settings-message" role="status">缓存已迁移</p>
      <div v-if="pending" class="migrate-confirm">
        <p>
          将缓存迁移到 <b>{{ pending }}</b
          >？复制完成后会删除原缓存并重启服务，素材库将短暂不可用。
        </p>
        <div class="actions-left">
          <button class="danger" @click="confirmMigrate">开始迁移</button>
          <button class="pref-action" @click="pending = null">取消</button>
        </div>
      </div>
    </section>

    <section v-if="isAdmin" class="settings-group">
      <h3 class="pref-title">素材库维护</h3>
      <label class="pref-check">
        <input id="settings-rescan" type="checkbox" :checked="periodicRescan" @change="onPeriodicRescan" />
        定期重新扫描
      </label>
      <div class="pref-row">
        <span class="pref-label">重复图片</span>
        <button class="pref-action" aria-label="管理重复图片" @click="showDuplicates = true">管理…</button>
      </div>
      <div class="pref-row">
        <span class="pref-label">无效索引</span>
        <button class="pref-action" aria-label="清理无效索引" :disabled="cleaning" @click="runCleanup">{{ cleaning ? '正在检查…' : '清理' }}</button>
      </div>
    </section>
    <DuplicateManager v-if="isAdmin && showDuplicates" @close="showDuplicates = false" />
  </div>
</template>

<style scoped>
.cache-limit {
  width: 6em;
  margin: 0 4px;
  text-align: right;
}
.cache-location {
  flex: 1;
  min-width: 0;
  padding: 3px 0;
}
.cache-path {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  color: var(--fg-1);
  overflow-wrap: anywhere;
  user-select: text;
}

.migrate-confirm {
  padding: 12px 0;
  border-top: 1px solid var(--settings-line);
  overflow-wrap: anywhere;
}

.migrate-confirm p {
  margin: 0 0 10px;
}
</style>
