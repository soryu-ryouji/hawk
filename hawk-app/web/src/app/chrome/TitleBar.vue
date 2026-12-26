<script setup lang="ts">
// Eagle 式中栏顶栏（只覆盖内容区，左右栏通高）：侧栏开关 · 前进/后退 · 位置面包屑 ‖ 缩略图滑杆 ‖ 排序/筛选 · 搜索。
// 整条为窗口拖拽区域（双击空白切换最大化），交互控件单独 no-drag。
// 窄屏保留排序和筛选按钮，搜索框收为搜索按钮（点开浮层），
// 面包屑只显示当前层级（完整路径经侧栏抽屉导航）。横屏/宽屏布局不受影响。
import { computed, nextTick, ref, watch } from 'vue';
import { rescanFiles, SearchBox, ThumbSize, TrashToolbarAction, useLibraryStore } from '@/domains/library';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { useLayout } from '@/shared/composables/useLayout';
import Icon from '@/shared/ui/Icon.vue';
import { hasShell, isMac, shell } from '@/shared/lib/platform';
import { useImporterStore } from '@/domains/import';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { hasUnlockTicket } from '@/shared/api/client';
import { useConnectionLabel } from '@/shared/connection';
import type { MenuItem, QueryState } from '@/shared/types';

const store = useLibraryStore();
const taxonomy = useTaxonomyStore();
const importer = useImporterStore();
const connection = useConnectionLabel();
const { open: openMenu } = useContextMenu();
const { narrow } = useLayout();

/** 窄屏搜索浮层：搜索框退化为按钮后的展开形态（Enter 提交并关闭，Esc/点遮罩/× 关闭） */
const mobileSearchOpen = ref(false);
const mobileSearchInput = ref<InstanceType<typeof SearchBox> | null>(null);

watch(mobileSearchOpen, async (open) => {
  if (open) {
    await nextTick();
    mobileSearchInput.value?.focus();
  }
});

function openMobileSearch() {
  mobileSearchOpen.value = true;
}

function closeMobileSearch() {
  mobileSearchOpen.value = false;
}

const emit = defineEmits<{ 'open-settings': [] }>();
// 窗口控制避让仅在 Electron 无边框窗口下存在：Windows/Linux 为 fixed 右上角自绘按钮（侧栏隐藏时
// 本栏通栏，右端需预留）；macOS 为原生红绿灯（左端预留）。纯浏览器（含 iPhone，其 UA 含
// "like Mac OS X" 会被误判为 darwin）无任何窗口控件，不做避让
const reserveControls = hasShell && !isMac;
const reserveTraffic = hasShell && isMac;

/** 文件夹视图显示可点击面包屑（根 = 全部素材），其余视图显示固定标题 */
const breadcrumb = computed(() => {
  const view = store.view;
  if (view.kind !== 'folder') {
    return null;
  }
  const segs = view.path.split('/');
  return {
    kind: view.kind,
    segs: segs.map((name, i) => ({ name, path: segs.slice(0, i + 1).join('/') })),
  };
});

/** 排序选项（字段 × 方向，弹层单选；不再用顶栏大下拉） */
const SORT_OPTIONS: { label: string; orderBy: QueryState['orderBy']; order: 'asc' | 'desc' }[] = [
  { label: '修改时间 ↓', orderBy: 'modification_time', order: 'desc' },
  { label: '修改时间 ↑', orderBy: 'modification_time', order: 'asc' },
  { label: '名称 ↑', orderBy: 'name', order: 'asc' },
  { label: '名称 ↓', orderBy: 'name', order: 'desc' },
  { label: '大小 ↓', orderBy: 'size', order: 'desc' },
  { label: '大小 ↑', orderBy: 'size', order: 'asc' },
  { label: '评分 ↓', orderBy: 'star', order: 'desc' },
  { label: '评分 ↑', orderBy: 'star', order: 'asc' },
];

const currentSortLabel = computed(() => SORT_OPTIONS.find((o) => o.orderBy === store.query.orderBy && o.order === store.query.order)?.label ?? '');

/** 侧栏隐藏时局域网徽标的悬停提示：设备名（断开入口在侧栏库名下拉里） */
const remoteChipTitle = computed(() => `局域网直连：${connection.label.value}`);

/** 排序按钮：弹出菜单设置字段与方向（锚点模式：从按钮下方展开，不遮挡按钮）；有自有设置时附「跟随父级/恢复默认」 */
function openSortMenu(e: MouseEvent) {
  openMenu(sortMenuItems(), e, e.currentTarget as HTMLElement);
}

/** 排序菜单项（排序按钮使用） */
function sortMenuItems(): MenuItem[] {
  const items: MenuItem[] = SORT_OPTIONS.map((o) => ({
    label: o.label,
    checked: o.orderBy === store.query.orderBy && o.order === store.query.order,
    action: () => store.setQuery({ orderBy: o.orderBy, order: o.order }),
  }));
  const resetLabel = sortResetLabel.value;
  if (resetLabel) {
    items.push({ separator: true, label: '' }, { label: resetLabel, action: () => store.resetSort() });
  }

  return items;
}

/** 当前视图存在自有排序设置时给出重置入口文案；folder 回到父级继承，category/tag 回到默认 */
const sortResetLabel = computed(() => {
  const v = store.view;
  const has = (scope: string) => scope in store.viewPrefs;
  if (v.kind === 'folder') return has(`folder:${v.path}`) ? '跟随父级设置' : null;
  if (v.kind === 'category') return has(`category:${v.name}`) ? '恢复默认排序' : null;
  if (v.kind === 'tag') return has(`tag:${v.name}`) ? '恢复默认排序' : null;
  return null;
});

/** 双击标题栏空白区切换最大化；点在控件上不触发 */
function onDblClick(e: MouseEvent) {
  if ((e.target as HTMLElement).closest('button, input, select, .search-box')) {
    return;
  }
  void shell.toggleMaximizeWindow();
}
</script>

<template>
  <!-- 侧栏隐藏时本栏通栏：macOS 左端避让原生红绿灯，Windows/Linux 右端避让自绘窗口控制 -->
  <header
    class="titlebar"
    :class="{
      'reserve-traffic': reserveTraffic && !store.sidebarVisible,
      'reserve-controls': reserveControls && (narrow || !store.sidebarVisible || !store.inspectorVisible),
    }"
    @dblclick="onDblClick"
  >
    <div class="group left">
      <!-- 侧栏可见时开关在侧栏顶条右端；隐藏时挪到本栏左上角 -->
      <button v-if="!store.sidebarVisible" class="bar-btn" title="侧栏与检查器" @click="store.toggleSidebar()">
        <Icon name="panelLeft" :size="17" />
      </button>
      <button class="bar-btn history" title="后退" :disabled="!store.canGoBack" @click="store.goBack()">
        <Icon name="chevronLeft" :size="17" />
      </button>
      <button class="bar-btn history" title="前进" :disabled="!store.canGoForward" @click="store.goForward()">
        <Icon name="chevronRight" :size="17" />
      </button>

      <nav v-if="breadcrumb" class="location crumbs">
        <div v-if="!narrow" class="parents">
          <button class="crumb" @click="store.setView({ kind: 'all' })">全部素材</button>
          <template v-for="seg in breadcrumb.segs.slice(0, -1)" :key="seg.path">
            <Icon name="chevronRight" :size="12" class="sep" />
            <button class="crumb" :title="seg.path" @click="store.setView({ kind: breadcrumb.kind, path: seg.path })">
              {{ seg.name }}
            </button>
          </template>
          <Icon name="chevronRight" :size="12" class="sep" />
        </div>
        <span class="crumb current" :title="breadcrumb.segs.at(-1)?.path">{{ store.viewTitle }}</span>
      </nav>
      <span v-else class="location title">{{ store.viewTitle }}</span>
      <TrashToolbarAction v-if="store.isTrash" />

      <span v-if="store.selection.length" class="selected-count">已选 {{ store.selection.length }} 项</span>
      <span v-else-if="(store.activeFilterCount || store.query.keywords.length || store.ranked) && !store.loading && !store.lockedView" class="result-count"
        >{{ store.total.toLocaleString() }} 项</span
      >

      <!-- 局域网标识：来源区分是安全与认知底线（不可省略）。常规布局落在侧栏库名按钮上
           （「库名 [局域网]」，见 LibraryDropdown）；侧栏隐藏时由这条紧凑徽标兜住。 -->
      <span v-if="connection.isPeer.value && !store.sidebarVisible" class="remote-chip" :title="remoteChipTitle">
        <Icon name="globe" :size="12" />
        <span>局域网</span>
      </span>
    </div>

    <ThumbSize v-if="!narrow" class="zoom" />

    <div class="group right">
      <button
        v-if="hasUnlockTicket()"
        class="bar-btn relock"
        aria-label="重新锁定全部内容"
        :title="`重新锁定（${isMac ? '⌘' : 'Ctrl'} + Shift + L）`"
        @click="taxonomy.relockAll()"
      >
        <Icon name="unlock" :size="17" />
        <span>重新锁定</span>
      </button>
      <button
        v-else-if="taxonomy.unlockTarget && !store.lockedView"
        class="bar-btn"
        title="解锁全部内容"
        aria-label="解锁全部内容"
        @click="taxonomy.lockDialog = { mode: 'unlock', ...taxonomy.unlockTarget }"
      >
        <Icon name="lock" :size="17" />
      </button>
      <button
        v-if="!narrow"
        class="bar-btn layout-toggle"
        :title="store.squareGrid ? '切换到自适应布局' : '切换到等大网格'"
        aria-label="等大网格"
        :aria-pressed="store.squareGrid"
        @click="store.squareGrid = !store.squareGrid"
      >
        <Icon :name="store.squareGrid ? 'all' : 'justified'" :size="17" />
      </button>

      <!-- 上传（文件选择器）：仅浏览器/手机端显示——Electron 桌面端有拖拽导入，只读查看不可写 -->
      <button v-if="!hasShell && !store.viewerMode" class="bar-btn" title="导入文件" @click="importer.pickFiles()">
        <Icon name="upload" :size="17" />
      </button>

      <!-- 重新扫描：仅浏览器端显示——Electron 端走侧栏文件夹树右键菜单，只读查看不可写 -->
      <button v-if="!hasShell && !store.viewerMode" class="bar-btn" title="重新扫描素材库" @click="rescanFiles()">
        <Icon name="refresh" :size="17" />
      </button>

      <button
        class="bar-btn filter-btn"
        :aria-expanded="store.filterBarVisible"
        aria-controls="filterbar"
        :aria-label="store.activeFilterCount ? '筛选，已启用 ' + store.activeFilterCount + ' 项' : '筛选'"
        :class="{ active: store.filterBarVisible }"
        title="筛选工具列"
        @click="store.toggleFilterBar()"
      >
        <Icon name="filter" :size="17" />
        <span v-if="store.activeFilterCount" class="filter-count" aria-hidden="true">{{ store.activeFilterCount }}</span>
      </button>

      <button class="bar-btn sort-btn" :disabled="!!store.ranked" :title="store.ranked ? '按搜索结果排序' : `排序：${currentSortLabel}`" @click="openSortMenu">
        <Icon name="arrowUpDown" :size="17" />
      </button>

      <SearchBox v-if="!narrow" />

      <!-- 窄屏：搜索框退化为按钮，点开浮层输入 -->
      <button v-if="narrow" class="bar-btn mobile-search-btn" title="搜索" @click="openMobileSearch">
        <Icon name="search" :size="17" />
      </button>

      <button
        v-if="!narrow && store.sidebarVisible"
        class="bar-btn"
        :title="store.inspectorVisible ? '隐藏检查器' : '显示检查器'"
        :aria-pressed="store.inspectorVisible"
        @click="store.inspectorVisible = !store.inspectorVisible"
      >
        <Icon name="panelRight" :size="17" />
      </button>
      <button class="bar-btn settings-btn" title="设置" @click="emit('open-settings')">
        <Icon name="settings" :size="17" />
      </button>
    </div>

    <!-- 窄屏搜索浮层：占顶栏宽度的搜索框在窄屏退化为按钮后的展开形态 -->
    <div v-if="mobileSearchOpen" class="mobile-search-mask" @click="closeMobileSearch">
      <div class="mobile-search-bar" @click.stop>
        <SearchBox ref="mobileSearchInput" @done="closeMobileSearch" />
        <button class="bar-btn" title="关闭" @click="closeMobileSearch"><Icon name="close" :size="17" /></button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.titlebar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(max-content, 1fr);
  align-items: center;
  padding: 0 14px 0 10px;
  background: var(--bg-0);
  -webkit-app-region: drag;
  container-type: inline-size;
}
.titlebar.reserve-traffic {
  padding-left: 78px;
}
.titlebar.reserve-controls {
  padding-right: 136px;
}
.titlebar button,
.titlebar .search-box,
.mobile-search-mask {
  -webkit-app-region: no-drag;
}
.group {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}
.group.right {
  grid-column: 3;
  justify-self: end;
}
.zoom {
  width: clamp(124px, 16cqw, 166px);
  margin: 0 12px;
}
.group.right .search-box {
  width: clamp(156px, 22cqw, 232px);
  margin: 0 6px;
}
@container (max-width: 780px) {
  .zoom,
  .selected-count {
    display: none;
  }
}
@container (max-width: 615px) {
  .result-count {
    display: none;
  }
  .group.right .search-box {
    width: 132px;
    margin-inline: 2px;
  }
  .group.left :deep(.trash-clear span),
  .crumbs .parents {
    display: none;
  }
}
@container (max-width: 520px) {
  .group {
    gap: 0;
  }
  .group.right .search-box {
    width: 110px;
  }
}
.mobile-search-mask {
  position: fixed;
  inset: 0;
  z-index: 320;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 12vh;
}

.mobile-search-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  width: min(420px, 88vw);
  height: 40px;
  padding: 0 6px 0 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-1);
  color: var(--fg-1);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
}

.mobile-search-bar .search-box {
  display: flex;
  flex: 1;
  background: transparent;
  border: none;
}
.bar-btn {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 29px;
  height: 30px;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: #c7c8cc;
}

@media (hover: hover) {
  .bar-btn:hover {
    background: var(--hover);
    color: var(--fg-0);
  }
}

.bar-btn:disabled {
  opacity: 0.35;
  background: transparent;
  color: var(--fg-1);
  cursor: default;
}

.bar-btn:active:enabled {
  background: var(--selected);
}
.bar-btn.active {
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
}
.filter-btn {
  position: relative;
}
.filter-count {
  position: absolute;
  top: 0;
  right: -1px;
  min-width: 14px;
  border-radius: 7px;
  background: var(--accent);
  box-shadow: 0 0 0 1.5px var(--bg-0);
  color: #10151c;
  font:
    700 10px/14px 'Segoe UI',
    sans-serif;
  font-variant-numeric: tabular-nums;
}

.bar-btn.relock {
  color: #efbd72;
  background: #efbd7212;
}
.relock span {
  display: none;
}
@container (min-width: 1050px) {
  .bar-btn.relock {
    width: auto;
    padding: 0 8px;
    gap: 5px;
    font-size: 12px;
  }
  .relock span {
    display: inline;
  }
}
@media (hover: hover) {
  .bar-btn.relock:hover {
    background: #efbd7226;
  }
}

.location {
  margin: 0 7px;
  font-size: 13px;
  white-space: nowrap;
}

.title {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
}

.crumbs,
.parents {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 2px;
  overflow: hidden;
}

.crumb {
  padding: 2px 6px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-1);
  white-space: nowrap;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

@media (hover: hover) {
  button.crumb:hover {
    background: var(--hover);
    color: var(--fg-0);
  }
}

.crumb.current {
  flex-shrink: 0;
  max-width: 100%;
  color: var(--fg-0);
  font-weight: 600;
}

.sep {
  color: var(--fg-1);
}

.result-count,
.selected-count {
  flex: none;
  color: var(--fg-1);
  font-size: 12px;
  white-space: nowrap;
}

/* 侧栏隐藏时的局域网徽标：纯来源指示（断开入口在侧栏库名下拉，这里不做点击动作） */
.remote-chip {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
  margin-left: 2px;
  padding: 2px 8px;
  border: 1px solid var(--accent, #4a9eff);
  border-radius: 999px;
  color: var(--accent, #4a9eff);
  font-size: 12px;
  line-height: 1.4;
  white-space: nowrap;
}
@media (max-width: 959px), (pointer: coarse) and (max-width: 1200px) {
  .titlebar {
    padding-inline: 6px;
  }
  .bar-btn {
    width: 32px;
    height: 36px;
  }
}
@container (max-width: 405px) {
  .history:disabled {
    display: none;
  }
  .location {
    margin-inline: 2px;
  }
  .remote-chip {
    padding: 3px;
    border: none;
  }
  .remote-chip span {
    display: none;
  }
}
@container (max-width: 346px) {
  .group .bar-btn {
    width: 28px;
  }
  .group.left :deep(.trash-clear) {
    margin: 0;
    padding-inline: 4px;
  }
}
</style>
