<script setup lang="ts">
// 网格和检查器沿用主窗口状态，所有修改即时生效。
import { onMounted, ref } from 'vue';
import { ThumbSize, useLibraryStore } from '@/domains/library';
import { usePreviewStore } from '@/domains/preview';
import { ipcMessage } from '@/shared/connection';
import { hasShell, shell } from '@/shared/lib/platform';
import SelectBox from '@/shared/ui/SelectBox.vue';
import Icon from '@/shared/ui/Icon.vue';
import type { CloseAction } from '@/shared/types';

const store = useLibraryStore();
const preview = usePreviewStore();

/** 关窗行为偏好（config.toml，主进程为唯一事实源）：打开面板时拉取，切换即写 */
const closeAction = ref<CloseAction>('exit');
const closeOptions: { value: CloseAction; label: string }[] = [
  { value: 'exit', label: '直接退出' },
  { value: 'tray', label: '关闭到托盘' },
];

const openAtLogin = ref<boolean | null>();
const pendingLogin = ref<boolean>();
const loginError = ref('');

onMounted(async () => {
  if (!hasShell) return;
  void shell.getCloseAction().then((v) => {
    closeAction.value = v;
  });
  try {
    openAtLogin.value = await shell.getOpenAtLogin();
  } catch (error) {
    loginError.value = `无法读取开机自启动设置：${ipcMessage(error)}`;
  }
});

async function toggleOpenAtLogin(event: Event) {
  const enabled = (event.target as HTMLInputElement).checked;
  pendingLogin.value = enabled;
  loginError.value = '';
  try {
    await shell.setOpenAtLogin(enabled);
    openAtLogin.value = enabled;
  } catch (error) {
    loginError.value = ipcMessage(error);
  } finally {
    pendingLogin.value = undefined;
  }
}

function onCloseActionChange(action: CloseAction) {
  closeAction.value = action;
  void shell.setCloseAction(action);
}
</script>

<template>
  <div class="pane">
    <section class="settings-group">
      <h3 class="pref-title">素材浏览</h3>
      <div class="pref-row">
        <span class="pref-label">网格布局</span>
        <div class="layouts" role="group" aria-label="网格布局">
          <button :aria-pressed="!store.squareGrid" @click="store.squareGrid = false"><Icon name="justified" :size="15" />自适应</button>
          <button :aria-pressed="store.squareGrid" @click="store.squareGrid = true"><Icon name="all" :size="15" />等大网格</button>
        </div>
      </div>
      <div class="pref-row">
        <label class="pref-label" for="settings-thumb-size">缩略图尺寸</label>
        <div class="thumb-control">
          <ThumbSize id="settings-thumb-size" show-value />
        </div>
      </div>
      <label v-if="store.sidebarVisible" class="pref-check inspector-option">
        <input v-model="store.inspectorVisible" type="checkbox" />
        显示检查器
      </label>
    </section>

    <section class="settings-group">
      <h3 class="pref-title">{{ hasShell ? '窗口与预览' : '预览' }}</h3>
      <label v-if="hasShell" class="pref-check">
        <input
          id="settings-open-at-login"
          type="checkbox"
          role="switch"
          :checked="pendingLogin ?? openAtLogin ?? false"
          :disabled="openAtLogin == null || pendingLogin !== undefined"
          @change="toggleOpenAtLogin"
        />
        开机自启动
      </label>
      <p v-if="loginError" class="settings-message error" role="alert">{{ loginError }}</p>
      <div v-if="hasShell" class="pref-row">
        <span id="settings-close-action" class="pref-label">关闭窗口时</span>
        <SelectBox
          aria-labelledby="settings-close-action"
          :model-value="closeAction"
          :options="closeOptions"
          @update:model-value="onCloseActionChange($event as CloseAction)"
        />
      </div>
      <label class="pref-check">
        <input
          id="settings-hide-close"
          type="checkbox"
          :checked="preview.hidePreviewClose"
          @change="preview.setHidePreviewClose(($event.target as HTMLInputElement).checked)"
        />
        预览时隐藏关闭按钮
      </label>
    </section>
  </div>
</template>

<style scoped>
body.mobile .inspector-option {
  display: none;
}

.layouts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 7px;
  background: var(--bg-1);
}

.layouts button {
  flex: 1 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 26px;
  font-size: 12px;
  padding: 3px 10px;
  color: var(--fg-1);
  background: transparent;
  border: none;
  border-radius: 5px;
}
.layouts button:hover {
  background: var(--hover);
}
.layouts button[aria-pressed='true'] {
  color: var(--fg-0);
  background: var(--selected);
}
.thumb-control {
  width: min(100%, 288px);
}

@media (max-width: 460px) {
  .thumb-control {
    width: 100%;
  }
}
</style>
