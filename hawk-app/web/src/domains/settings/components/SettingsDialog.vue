<script setup lang="ts">
// 设置面板壳：左侧导航 + 右侧分区（子组件）的两栏结构（窄屏折叠为顶部横向页签）。
// 分区实现各自独立：SettingsAppearance（外观，实时生效）/ 网络分区内再分两个标签页
// （局域网访问 / 本机高级设置）/ SettingsStorage / SettingsUpdate（仅 Electron）/
// SettingsConnection（连接，仅局域网 web 端）。外层分区与网络内标签都用 v-show 保活：
// LAN 编辑中字段、发现结果与更新下载进度在切换后不丢。
// 交互要点：
// - 遮罩「按下与抬起都落在遮罩上」才关闭：在端口输入框里拖动选择文本、拖动滑杆时滑出面板松开，
//   click 事件落在 mousedown/mouseup 目标的共同祖先（遮罩）上，按 click.self 判定会误关面板丢失未保存
//   的配置——改用 pointerdown/pointerup 配对判定，从面板内开始的拖拽不再触发关闭。
// - Esc 关闭（捕获阶段拦截并阻断全局快捷键；IME 组合态已被 main.ts 更早的捕获监听拦下）。
// - 打开期间挂 body.dialog-open 挂起窗口拖拽区（同 ContextMenu 的 body.menu-open）：Electron 的
//   -webkit-app-region: drag 由 OS 命中测试优先消费，不禁用的话点遮罩盖住的标题栏会变成拖动窗口。
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useEventListener } from '@vueuse/core';
import { hasShell, isMac } from '@/shared/lib/platform';
import { useLibraryStore } from '@/domains/library';
import Icon from '@/shared/ui/Icon.vue';
import SettingsPlugins from './SettingsPlugins.vue';
import SettingsAppearance from './SettingsAppearance.vue';
import SettingsHiding from './SettingsHiding.vue';
import SettingsLan from './SettingsLan.vue';
import SettingsLanConnect from './SettingsLanConnect.vue';
import SettingsLanKeys from './SettingsLanKeys.vue';
import SettingsLanDevices from './SettingsLanDevices.vue';
import SettingsAdvanced from './SettingsAdvanced.vue';
import SettingsStorage from './SettingsStorage.vue';
import SettingsUpdate from './SettingsUpdate.vue';
import SettingsConnection from './SettingsConnection.vue';

const emit = defineEmits<{ close: [] }>();

const sections = [
  { id: 'appearance', label: '外观', icon: 'all', terms: '缩略图 尺寸 关闭 预览 托盘' },
  { id: 'hiding', label: '隐藏项', icon: 'eyeOff', terms: '全局 文件夹 分类 标签' },
  { id: 'network', label: '网络', icon: 'globe', terms: '局域网 端口 高级 配对 网站 访问 密钥 设备 API', desktop: true },
  {
    id: 'plugins',
    label: '插件',
    icon: 'inbox',
    terms: '浏览器 扩展 图片收集 Chrome Firefox Safari AI MCP 语义 以图搜图 远程 安装 导入 本地 命令',
    desktop: true,
  },
  { id: 'storage', label: '存储', icon: 'folder', terms: '重复 缓存 扫描 清理 文件', desktop: true },
  { id: 'update', label: '更新', icon: 'refresh', terms: '版本 下载 通道', desktop: true },
  { id: 'connection', label: '连接', icon: 'globe', terms: '退出 登录 设备', desktop: false },
] as const;
type Section = (typeof sections)[number]['id'];
const section = ref<Section>('appearance');
const visited = ref(new Set<Section>(['appearance']));
const filter = ref('');
const matches = computed(() =>
  sections.filter((s) => (!('desktop' in s) || s.desktop === hasShell) && (s.label + ' ' + s.terms).toLowerCase().includes(filter.value.trim().toLowerCase())),
);
function goTo(id: Section) {
  if (id === 'network' && /端口|高级|api/i.test(filter.value)) networkTab.value = 'advanced';
  section.value = id;
  filter.value = '';
}
watch(section, (id) => {
  visited.value.add(id);
});

/** 网络分区内的二级标签：局域网访问 / 高级（端口等低频配置放最右侧） */
type NetworkTab = 'lan-access' | 'advanced';
const networkTab = ref<NetworkTab>('lan-access');
const networkTabs = [
  { id: 'lan-access', label: '局域网访问' },
  { id: 'advanced', label: '高级' },
] as const;

const store = useLibraryStore();
/** 只有本地管理员能管理本机网络设置。纯远程会话可能没有启动本机 daemon。 */
const isAdmin = computed(() => store.role === 'admin');

const searchField = ref<HTMLInputElement>();
const opener = document.activeElement;
onMounted(() => {
  document.body.classList.add('dialog-open');
  if (!navigator.maxTouchPoints) searchField.value?.focus();
});
onUnmounted(() => {
  document.body.classList.remove('dialog-open');
  if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
});

// ---- 遮罩关闭：按下与抬起都落在遮罩上才关（面板内开始的拖拽出面板松开不误关） ----
let downOnMask = false;

function onMaskDown(e: PointerEvent) {
  downOnMask = e.target === e.currentTarget;
}

function onMaskUp(e: PointerEvent) {
  if (downOnMask && e.target === e.currentTarget) {
    emit('close');
  }
  downOnMask = false;
}

// Esc 关闭：捕获阶段处理并阻断冒泡，避免全局快捷键（关预览/菜单）跟着触发
useEventListener(
  window,
  'keydown',
  (e) => {
    // 配对二维码 / 重复图片弹窗在上层自己处理 Esc；不能同时关掉底层设置面板
    if (document.body.classList.contains('lan-key-open') || document.body.classList.contains('duplicate-dialog-open')) {
      return;
    }
    if (e.defaultPrevented || e.isComposing || document.querySelector('.settings-dialog [aria-haspopup="listbox"][aria-expanded="true"]')) return;
    if (e.key === 'Escape') {
      // 端口输入框优先撤销草稿，防止关闭对话框时失焦提交。
      if (e.target instanceof HTMLElement && e.target.hasAttribute('data-port-draft')) return;
      e.preventDefault();
      e.stopPropagation();
      if (filter.value) filter.value = '';
      else emit('close');
    }
  },
  { capture: true },
);
</script>

<template>
  <Teleport to="body">
    <div class="mask" @pointerdown="onMaskDown" @pointerup="onMaskUp">
      <div class="dialog settings-dialog" role="dialog" aria-modal="true" aria-label="设置">
        <header class="dialog-head">
          <button v-if="isMac" class="icon-btn dialog-close" title="关闭 (Esc)" @click="emit('close')">
            <Icon name="close" :size="14" />
          </button>
          <span v-else class="dialog-head-spacer" />
          <span class="dialog-title">设置</span>
          <button v-if="!isMac" class="icon-btn dialog-close" title="关闭 (Esc)" @click="emit('close')">
            <Icon name="close" :size="14" />
          </button>
          <span v-else class="dialog-head-spacer" />
        </header>

        <div class="dialog-main">
          <nav class="nav" aria-label="设置分区">
            <input
              ref="searchField"
              v-model="filter"
              type="search"
              placeholder="搜索设置"
              aria-label="搜索设置"
              @keydown.enter="!$event.isComposing && matches[0] && goTo(matches[0].id)"
            />
            <button
              v-for="s in matches"
              :key="s.id"
              class="nav-item"
              :class="{ active: section === s.id }"
              :aria-current="section === s.id ? 'page' : undefined"
              @click="goTo(s.id)"
            >
              <Icon :name="s.icon" :size="15" />{{ s.label }}
            </button>
            <span v-if="!matches.length" class="hint">未找到设置</span>
          </nav>

          <!-- 首次访问才挂载，切换分区后保留编辑和下载状态。 -->
          <SettingsAppearance v-show="section === 'appearance'" />
          <SettingsPlugins :active="section === 'plugins'" v-if="hasShell && visited.has('plugins')" v-show="section === 'plugins'" />
          <SettingsHiding v-if="visited.has('hiding')" v-show="section === 'hiding'" />
          <!-- 远程会话只挂载连接面板，避免隐藏的高级页读取本机端口。 -->
          <div v-if="hasShell && visited.has('network')" v-show="section === 'network'" class="pane network-pane">
            <div v-if="isAdmin" class="subnav" role="tablist" aria-label="网络设置">
              <button
                v-for="tab in networkTabs"
                :key="tab.id"
                type="button"
                role="tab"
                class="subnav-item"
                :class="{ active: networkTab === tab.id }"
                :aria-selected="networkTab === tab.id"
                @click="networkTab = tab.id"
              >
                {{ tab.label }}
              </button>
            </div>
            <div v-show="!isAdmin || networkTab === 'lan-access'" class="tab-content lan-access" :role="isAdmin ? 'tabpanel' : undefined">
              <template v-if="isAdmin">
                <SettingsLanKeys />
                <SettingsLanDevices />
              </template>
              <p v-else class="hint">当前正在浏览其他设备的素材库。打开本地素材库后，可管理本机端口、连接密钥和已配对设备。</p>
              <SettingsLanConnect />
              <SettingsLan v-if="isAdmin" />
            </div>
            <div v-if="isAdmin" v-show="networkTab === 'advanced'" class="tab-content" role="tabpanel">
              <SettingsAdvanced />
            </div>
          </div>
          <SettingsStorage v-if="hasShell && visited.has('storage')" v-show="section === 'storage'" />
          <SettingsUpdate v-if="hasShell && visited.has('update')" v-show="section === 'update'" />
          <SettingsConnection v-if="!hasShell && visited.has('connection')" v-show="section === 'connection'" />
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style src="./settings-shared.css"></style>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 170;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.5);
}

/* 标题栏常驻，只有内容区滚动。
   高度固定（钳制视口）：分区切换/开关展开细节/错误条出现只改变内容区滚动，
   面板尺寸不变，避免界面跳跃 */
.dialog {
  width: min(720px, calc(100vw - 32px));
  height: min(570px, 86vh);
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.4);
  overflow: hidden;
}

.dialog-head {
  display: grid;
  grid-template-columns: 28px 1fr 28px;
  align-items: center;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
}

.dialog-title {
  text-align: center;
  font-weight: 600;
}

.dialog-close {
  justify-self: center;
}

.dialog-head-spacer {
  width: 28px;
  height: 28px;
}

/* ---- 左导航 + 右内容；窄屏折叠为顶部横向页签 ---- */
.dialog-main {
  flex: 1;
  min-height: 0;
  display: flex;
}

.nav {
  flex: none;
  width: 158px;
  background: var(--bg-0);
  overflow-y: auto;
  padding: 14px 10px;
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.nav input {
  min-width: 0;
  padding: 6px 8px;
  margin: 0 0 10px;
  font-size: 12px;
}
.nav-item {
  display: flex;
  gap: 10px;
  align-items: center;
  min-height: 34px;
  text-align: left;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--fg-1);
  padding: 6px 10px;
}

@media (hover: hover) {
  .nav-item:hover {
    background: var(--bg-3);
    color: var(--fg-0);
  }
}

.nav-item.active {
  background: color-mix(in srgb, var(--accent) 18%, var(--bg-1));
  color: var(--fg-0);
  font-weight: 600;
}

/* ---- 网络分区内的二级标签：独立滚动的仍是 .pane，标签是内容区首行 ---- */
.network-pane {
  gap: 12px;
  /* 手动配对展开触发纵向滚动时预留滚动条宽度，避免内容区横向抖动 */
  scrollbar-gutter: stable;
}

.subnav {
  flex: none;
  display: flex;
  gap: 18px;
  padding: 0 2px;
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
  overflow-y: hidden;
  /* 标签不足一屏时不要出现滚动条；窄屏仍可横向滚动 */
  scrollbar-width: none;
}

.subnav::-webkit-scrollbar {
  display: none;
}

.subnav-item {
  flex: none;
  margin-bottom: -1px;
  padding: 2px 0 8px;
  border: none;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--fg-1);
  font-size: 12px;
  white-space: nowrap;
}

@media (hover: hover) {
  .subnav-item:hover {
    color: var(--fg-0);
  }
}

.subnav-item.active {
  color: var(--fg-0);
  border-bottom-color: var(--accent);
  font-weight: 600;
}

.tab-content {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* 窄屏（手机竖屏）：导航折叠为顶部横向页签，内容占满剩余宽度 */
@media (max-width: 520px) {
  .dialog-main {
    flex-direction: column;
  }

  .nav {
    width: auto;
    flex-direction: row;
    border-right: none;
    border-bottom: 1px solid var(--border);
    padding: 8px 10px;
  }

  .nav input,
  .nav-item .icon {
    display: none;
  }
  .nav {
    overflow-x: auto;
  }
  .nav-item {
    justify-content: center;
    flex: 1 0 auto;
    text-align: center;
  }
}
</style>
