<script setup lang="ts">
// 侧栏「素材库」下拉：库名触发按钮 + 下方对齐展开的历史库浮层（下拉模式，非右键菜单）。
// 浮层 Teleport 到 body 且 fixed 定位：侧栏有 overflow-y: auto，组件内绝对定位会被裁剪；
// 视觉与 SelectBox/ContextMenu 统一（底色/边框/阴影/勾选标记）。
// 历史由主进程记录（最近在前），当前库打勾且不可移除；目录已删的置灰不可切换但可移除记录。
// 换库就绪经 hawk:server-started 事件驱动 App 原地重启数据。
import { nextTick, onBeforeUnmount, ref, watch, computed } from 'vue';
import { hasShell, shell } from '@/shared/lib/platform';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { useLibraryStore } from '@/domains/library';
import { renameLibrary } from '@/domains/library';
import { useConnectionLabel } from '@/shared/connection';
import { useLanStore } from '@/domains/lan';
import Icon from '@/shared/ui/Icon.vue';
import PromptDialog from '@/shared/ui/PromptDialog.vue';
import type { LanPeerProfile, LibraryHistoryItem, MenuItem } from '@/shared/types';

const store = useLibraryStore();
const menu = useContextMenu();
const lanStore = useLanStore();
const connection = useConnectionLabel();

const open = ref(false);
const current = ref<string | null>(null);
const libraries = ref<LibraryHistoryItem[]>([]);
/** 已配对的局域网素材库 */
const lanPeers = ref<LanPeerProfile[]>([]);
const triggerRef = ref<HTMLElement | null>(null);
const panelRef = ref<HTMLElement | null>(null);
const pos = ref({ x: 0, y: 0, width: 0 });
/** 浮层与触发按钮的间距 */
const PANEL_GAP = 4;
/** 每次打开递增：快速开关时旧请求的结果直接丢弃，不覆盖新一轮的数据 */
let loadSeq = 0;

watch(open, (visible) => {
  if (!visible) {
    unbindOutside();
    return;
  }
  bindOutside();
  // 定位与数据加载解耦：先挂出面板再去拉数据——远程设备列表要绕 hawk-server 一圈（服务端
  // 不可达时能磨到超时），等它回来再定位会让浮层先在旧坐标/零尺寸上错位一下
  void placePanel();
  void loadPanelData();
});

function close(): void {
  open.value = false;
}

/** 浮层数据：历史库（IPC，快）+ 远程分区（需拉服务端设备列表，慢）。任一步失败不拖塌浮层，
 *  远程分区缺席即可（接入未启用/离线也不占面板） */
async function loadPanelData(): Promise<void> {
  const seq = ++loadSeq;
  try {
    const res = await shell.listLibraries();
    if (seq !== loadSeq) {
      return;
    }
    current.value = res.current;
    libraries.value = res.libraries;
    try {
      lanPeers.value = (await shell.lanPeers()).peers;
    } catch {
      lanPeers.value = [];
    }
  } catch {
    // 历史库读取失败不拖塌浮层。
  }
}

/** 锚点定位：位置在面板挂载前同步写入（下方展开），挂载后按实际高度决定是否向上翻转。
 *  期间关闭过就直接放弃——面板已卸载，不碰 null 引用 */
async function placePanel(): Promise<void> {
  const trigger = triggerRef.value;
  if (!trigger) {
    return;
  }
  const rect = trigger.getBoundingClientRect();
  pos.value = { x: rect.left, y: rect.bottom + PANEL_GAP, width: rect.width };
  await nextTick();
  const panel = panelRef.value;
  if (!panel || !open.value) {
    return;
  }
  // 面板挂在 body 末尾，移入焦点以便 Tab 从第一条可用记录开始。
  panel.focus({ preventScroll: true });
  const height = panel.offsetHeight;
  if (rect.bottom + PANEL_GAP + height > window.innerHeight && rect.top - PANEL_GAP - height > 0) {
    pos.value = { x: rect.left, y: rect.top - PANEL_GAP - height, width: rect.width };
  }
}

/** 面板开着才应答的外界事件：改窗/侧栏滚动关闭，Esc 关闭，点外部关闭 */
function bindOutside(): void {
  window.addEventListener('resize', close);
  window.addEventListener('scroll', onScroll, true);
  document.addEventListener('mousedown', onOutside, true);
  document.addEventListener('focusin', onOutside, true);
  document.addEventListener('keydown', onKeydown, true);
}

function unbindOutside(): void {
  window.removeEventListener('resize', close);
  window.removeEventListener('scroll', onScroll, true);
  document.removeEventListener('mousedown', onOutside, true);
  document.removeEventListener('focusin', onOutside, true);
  document.removeEventListener('keydown', onKeydown, true);
}

/** 触发器悬停提示：局域网浏览时给来源与设备名。 */
const triggerTitle = computed(() => (connection.isPeer.value ? `局域网 · ${connection.label.value}` : store.library?.path));

/** 断开远程会话回本地库：徽标取代了原顶栏标识，断开入口收进浮层顶部（同点当前本地库的效果） */
async function disconnectRemote(): Promise<void> {
  close();
  await connection.disconnect();
}

/** 侧栏滚动时浮层不跟随，直接关闭（浮层自身滚动除外：scroll 捕获阶段也会经过 window） */
function onScroll(event: Event): void {
  if (panelRef.value?.contains(event.target as Node)) {
    return;
  }
  close();
}

function onOutside(event: Event): void {
  const target = event.target as Node;
  if (triggerRef.value?.contains(target) || panelRef.value?.contains(target)) {
    return;
  }
  // 右键菜单上的点按（移除历史项等）不算外部：面板保持，连续处理多条记录
  if (target instanceof Element && target.closest('[data-context-menu]')) {
    return;
  }
  close();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.stopPropagation();
    close();
    triggerRef.value?.focus();
  }
}

/** 切换素材库：仅对存在的非当前库生效（已删除项置灰）；
 *  远程浏览中点本地当前库 = 断开远程会话回切 */
function switchTo(lib: LibraryHistoryItem): void {
  if (!lib.exists) {
    return;
  }
  if (lib.path === current.value) {
    if (connection.isPeer.value) {
      close();
      void connection.disconnect();
    }
    return;
  }
  close();
  void shell.openLibrary(lib.path);
}

/** 连接已配对的局域网设备；失败在 toast 中展示，不阻塞浮层关闭 */
async function connectLan(peer: LanPeerProfile): Promise<void> {
  if (connection.isLan.value && connection.peerId.value === peer.id) {
    return;
  }
  close();
  await lanStore.connect(peer.id);
  if (lanStore.error) {
    store.showToast(lanStore.error);
    lanStore.error = null;
  }
}

/** 从历史移除一条记录（只删记录不动目录；当前库不可移除），浮层原地刷新 */
async function remove(lib: LibraryHistoryItem): Promise<void> {
  const res = await shell.removeLibrary(lib.path);
  current.value = res.current;
  libraries.value = res.libraries;
}

/** 条目右侧 `···`：存在库可打开目录；当前库可重命名（改名走 daemon API，非当前库无进程服务）；
 *  其余条目（含目录已删除的）可移除历史记录 */
function openItemMenu(lib: LibraryHistoryItem, e: MouseEvent): void {
  const anchor = e.currentTarget as HTMLElement;
  const items: MenuItem[] = [];
  if (lib.exists) {
    items.push({ label: '打开素材库文件夹', action: () => void shell.openLibraryFolder(lib.path) });
  }
  if (lib.path === current.value) {
    items.push({
      label: '重命名',
      // 面板先收起：改名弹窗单独存在，不压在浮层上方
      action: () => {
        close();
        renameTarget.value = lib.path;
      },
    });
  } else {
    items.push({ label: '从列表中移除', danger: true, action: () => void remove(lib) });
  }
  menu.open(items, e, anchor);
}

/** 重命名目标库路径（非空即弹输入框） */
const renameTarget = ref('');

/** 提交改名：走 daemon PATCH /library/info，成功后就地更新浮层条目；其他端经 library.updated 事件对齐 */
async function submitRename(name: string): Promise<void> {
  const path = renameTarget.value;
  renameTarget.value = '';
  if (path !== current.value) {
    return;
  }
  if (name !== store.library?.name) {
    const ok = await renameLibrary(name);
    if (!ok) {
      return;
    }
    // 浮层开着时就地改条目；重开浮层经 listLibraries 重拉兜底
    libraries.value = libraries.value.map((l) => (l.path === path ? { ...l, name } : l));
  }
}

/** 底部「打开文件夹…」：弹系统目录选择框加入新库 */
function pickFolder(): void {
  close();
  void shell.selectLibrary();
}

onBeforeUnmount(() => {
  unbindOutside();
});
</script>

<template>
  <!-- 浏览器只展示当前库，桌面端可切换库。 -->
  <component
    :is="hasShell ? 'button' : 'div'"
    ref="triggerRef"
    class="library-name"
    :class="{ open }"
    :title="hasShell ? triggerTitle : store.library?.name"
    :aria-expanded="hasShell ? open : undefined"
    @click="hasShell && (open = !open)"
    @dblclick.stop
  >
    <span class="library-icon"><Icon name="archive" :size="16" /></span>
    <span class="lib-text">{{ store.library?.name ?? 'hawk' }}</span>
    <span v-if="connection.isPeer.value" class="badge">局域网</span>
    <Icon v-if="hasShell" name="chevronsUpDown" :size="13" class="lib-chev" />
  </component>
  <Teleport to="body">
    <div
      v-if="open"
      ref="panelRef"
      class="lib-panel"
      role="group"
      tabindex="-1"
      aria-label="切换素材库"
      :style="{ left: pos.x + 'px', top: pos.y + 'px', width: pos.width + 'px' }"
    >
      <!-- 远程浏览中：显式断开入口（回到本地库，徽标随之消失） -->
      <template v-if="connection.isPeer.value">
        <button type="button" class="lib-item" :title="`当前浏览：${connection.label.value}`" @click="disconnectRemote">
          <span class="check" />
          <span class="label">断开局域网连接 · 回到我的库</span>
          <Icon name="close" :size="12" />
        </button>
        <div class="separator" />
      </template>
      <div v-for="lib in libraries" :key="lib.path" class="library-row">
        <button
          type="button"
          class="lib-item"
          :aria-current="lib.path === current && !connection.isPeer.value"
          :disabled="!lib.exists"
          :title="lib.path"
          @click="switchTo(lib)"
        >
          <span class="check"><Icon v-if="lib.path === current && !connection.isPeer.value" name="check" :size="14" /></span>
          <span class="label">{{ lib.exists ? lib.name : `${lib.name}（已删除）` }}</span>
        </button>
        <button type="button" class="more" title="更多操作" :aria-label="lib.name + '的更多操作'" @click.stop="openItemMenu(lib, $event)">···</button>
      </div>
      <!-- 局域网素材库：已配对设备，直连不经服务器（与远程分区用徽标区分来源） -->
      <template v-if="lanPeers.length > 0">
        <div class="separator" />
        <button
          v-for="peer in lanPeers"
          :key="peer.id"
          type="button"
          class="lib-item"
          :aria-current="connection.isLan.value && peer.id === connection.peerId.value"
          :title="`${peer.name} · ${peer.library_name} · ${peer.url}`"
          @click="connectLan(peer)"
        >
          <span class="check"><Icon v-if="connection.isLan.value && peer.id === connection.peerId.value" name="check" :size="14" /></span>
          <span class="label">{{ peer.name }}（{{ peer.library_name }}）{{ lanStore.connectingId === peer.id ? ' 连接中…' : '' }}</span>
          <span class="badge">局域网</span>
        </button>
      </template>
      <div class="separator" />
      <button type="button" class="lib-item" @click="pickFolder">
        <Icon name="folder" :size="14" />
        <span class="label">打开文件夹…</span>
      </button>
    </div>
  </Teleport>

  <PromptDialog
    v-if="renameTarget"
    title="重命名素材库"
    placeholder="素材库名称"
    :default-value="libraries.find((l) => l.path === renameTarget)?.name"
    :dismiss-on-mask="false"
    @confirm="submitRename"
    @cancel="renameTarget = ''"
  />
</template>

<style scoped>
.library-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  height: 32px;
  padding: 0 6px;
  border: none;
  border-radius: 7px;
  background: transparent;
  font-size: 14px;
  font-weight: 600;
  -webkit-app-region: no-drag;
}

.library-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  color: white;
  background: linear-gradient(#52afff, #1775ef);
  box-shadow: inset 0 1px 0 #fff3;
}

.lib-text,
.lib-item .label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lib-chev {
  margin-left: -3px;
  color: var(--fg-1);
}

.badge {
  flex: none;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 500;
  color: color-mix(in srgb, var(--accent) 68%, white);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
}

.library-name.open {
  background: var(--selected);
}

.lib-panel {
  position: fixed;
  z-index: 300;
  min-width: min(240px, calc(100vw - 24px));
  max-width: calc(100vw - 24px);
  max-height: min(320px, calc(100dvh - var(--chrome-height) - 54px));
  overflow-y: auto;
  padding: 5px;
  border-radius: 10px;
  background: var(--bg-2);
  border: 1px solid color-mix(in srgb, var(--border) 90%, white);
  box-shadow: 0 10px 30px #0006;
}

.lib-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  min-height: 30px;
  padding: 4px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  text-align: left;
}

.lib-item:disabled {
  opacity: 0.45;
}

.lib-item[aria-current='true'] {
  font-weight: 600;
}

.lib-item .check {
  display: flex;
  width: 14px;
  flex: none;
  color: var(--accent);
}

.lib-item .label {
  flex: 1;
}

.library-row {
  display: flex;
  align-items: center;
}

.more {
  flex: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  background: transparent;
  line-height: 1;
  font-weight: 600;
  letter-spacing: 1px;
  color: var(--fg-1);
}

@media (hover: hover) {
  button.library-name:hover,
  .lib-item:hover:enabled,
  .more:hover {
    color: #fff;
    background: var(--hover);
  }

  body:not(.touch) .library-row:not(:hover, :focus-within) .more {
    opacity: 0;
  }
}

.separator {
  height: 1px;
  margin: 4px 8px;
  background: var(--border);
}

.separator:first-child,
.separator + .separator {
  display: none;
}

body.touch :is(.library-name, .lib-item, .more) {
  min-height: 40px;
}

body.touch .more {
  width: 40px;
}
</style>
