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
  {
    id: 'appearance',
    label: '外观',
    icon: 'settings',
    terms: '缩略图 尺寸 布局 自适应 等大 网格 检查器 关闭 预览' + (hasShell ? ' 托盘 开机自启动 开机启动 自动启动 登录' : ''),
  },
  { id: 'hiding', label: '隐藏项', icon: 'eyeOff', terms: '全局 文件夹 分类 标签' },
  { id: 'network', label: '网络', icon: 'globe', terms: '局域网 端口 高级 配对 网站 访问 密钥 设备 API', desktop: true },
  {
    id: 'plugins',
    label: '插件',
    icon: 'puzzle',
    terms: '浏览器 扩展 图片收集 Chrome Firefox Safari AI MCP 语义 以图搜图 远程 安装 导入 本地 命令',
    desktop: true,
  },
  { id: 'storage', label: '存储', icon: 'hardDrive', terms: '重复 缓存 扫描 清理 文件', desktop: true },
  { id: 'update', label: '更新', icon: 'refresh', terms: '版本 下载 通道', desktop: true },
  { id: 'connection', label: '连接', icon: 'globe', terms: '退出 登录 设备', desktop: false },
] as const;
type Section = (typeof sections)[number]['id'];
const section = ref<Section>('appearance');
const sectionTitle = computed(() => sections.find((s) => s.id === section.value)?.label);
const visited = ref(new Set<Section>(['appearance']));
const filter = ref('');
const matches = computed(() =>
  sections.filter((s) => (!('desktop' in s) || s.desktop === hasShell) && (s.label + ' ' + s.terms).toLowerCase().includes(filter.value.trim().toLowerCase())),
);
function goTo(id: Section) {
  if (id === 'network' && filter.value.trim()) networkTab.value = /端口|高级|api/i.test(filter.value) ? 'advanced' : 'lan-access';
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
        <nav class="nav" aria-label="设置分区">
          <h2 class="dialog-title">设置</h2>
          <label class="nav-search">
            <Icon name="search" :size="15" />
            <input
              ref="searchField"
              v-model="filter"
              type="search"
              placeholder="搜索设置"
              aria-label="搜索设置"
              @keydown.enter="!$event.isComposing && matches[0] && goTo(matches[0].id)"
            />
          </label>
          <div class="nav-list">
            <button
              v-for="s in matches"
              :key="s.id"
              class="nav-item"
              :class="{ active: section === s.id, boundary: !filter && (s.id === 'network' || s.id === 'connection' || s.id === 'update') }"
              :aria-current="section === s.id ? 'page' : undefined"
              @click="goTo(s.id)"
            >
              <Icon :name="s.icon" :size="16" />{{ s.label }}
            </button>
            <span v-if="!matches.length" class="hint">未找到设置</span>
          </div>
        </nav>

        <section class="dialog-main" :aria-label="sectionTitle">
          <header class="dialog-head">
            <h2 class="dialog-title">{{ sectionTitle }}</h2>
            <button class="icon-btn" :class="{ 'close-left': isMac }" aria-label="关闭设置" title="关闭 (Esc)" @click="emit('close')">
              <Icon name="close" :size="16" />
            </button>
          </header>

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
        </section>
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
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 46%);
}

.dialog {
  --heading-height: 48px;
  width: min(904px, 100vw - 32px);
  height: min(652px, 100dvh - 40px);
  display: grid;
  grid-template-columns: clamp(164px, 25%, 224px) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  padding: 7px 7px 7px 0;
  background: var(--bg-1);
  border: 1px solid var(--settings-line);
  border-radius: 11px;
  box-shadow: 0 16px 46px rgb(0 0 0 / 36%);
  overflow: hidden;
}

.nav,
.dialog-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.nav {
  padding: 0 12px;
}

.dialog-main {
  background: var(--bg-2);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 2px 6px rgb(0 0 0 / 16%);
  overflow: hidden;
}

.dialog-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  padding: 0 10px 0 16px;
}

.dialog-title {
  display: flex;
  flex: 1;
  align-items: center;
  min-height: var(--heading-height);
  font-size: 14px;
  font-weight: 600;
}

.nav > .dialog-title {
  flex: none;
}

.close-left {
  order: -1;
  margin-left: -6px;
}

.nav-search {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  flex: none;
  padding: 0 9px;
  background: var(--bg-0);
  border: 1px solid var(--settings-line);
  border-radius: 6px;
  color: var(--fg-1);
}

.nav-search:focus-within {
  color: var(--fg-0);
  border-color: var(--accent);
}

.nav-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: none;
  background: none;
  color: var(--fg-0);
  padding: 0;
  outline: none;
  color-scheme: dark;
}

.nav-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.nav-item {
  flex: none;
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  min-height: 33px;
  padding: 6px 9px;
  border-radius: 6px;
  border: none;
  background: none;
}

.nav-item.boundary {
  margin-top: 10px;
}

.nav-item.boundary::before {
  content: '';
  position: absolute;
  inset: -6px 0 auto;
  height: 1px;
  background: var(--border);
}

@media (hover: hover) {
  .nav-item:hover,
  .subnav-item:hover {
    color: var(--fg-0);
    background: var(--hover);
  }
}

.nav-item.active,
.subnav-item.active {
  background: var(--selected);
  color: var(--fg-0);
}

.subnav {
  display: flex;
  gap: 2px;
  padding: 3px;
  border-radius: 7px;
  background: var(--bg-1);
}

.subnav-item {
  flex: 1;
  min-height: 28px;
  border: none;
  border-radius: 5px;
  background: none;
  color: var(--fg-1);
}

.tab-content {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

@media (max-width: 620px) {
  .dialog {
    --heading-height: 40px;
    width: calc(100vw - 16px);
    height: min(652px, 100dvh - 16px);
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    padding: 6px;
  }

  .nav {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    column-gap: 16px;
    padding: 0 6px;
  }

  .nav-list {
    grid-column: 1 / -1;
    flex-direction: row;
    overflow: auto hidden;
    scrollbar-width: none;
    padding: 4px 0 8px;
  }

  .nav-item {
    flex: 1 0 auto;
    justify-content: center;
    padding: 5px 9px;
  }

  .nav-item.boundary {
    margin-top: 0;
  }

  .nav-item.boundary::before,
  .nav-item .icon {
    display: none;
  }

  .dialog-head {
    padding: 0 6px 0 10px;
  }
}

@media (max-height: 420px) {
  .dialog {
    --heading-height: 36px;
    height: calc(100dvh - 12px);
  }
}
</style>
