<script setup lang="ts">
// Eagle 式中栏顶栏（只覆盖内容区，左右栏通高）：侧栏开关 · 前进/后退 · 位置面包屑 ‖ 缩略图滑杆 ‖ 排序/筛选 · 搜索。
// 整条为窗口拖拽区域（双击空白切换最大化），交互控件单独 no-drag。
// 窄屏保留排序和筛选按钮，搜索框收为搜索按钮（点开浮层），
// 面包屑只显示当前层级（完整路径经侧栏抽屉导航）。横屏/宽屏布局不受影响。
import { computed, nextTick, ref, watch } from 'vue';
import { rescanFiles, SearchBox, TrashToolbarAction, useLibraryStore } from '@/domains/library';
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

/** 上传文件选择器：多选，选定即逐个上传；input 隐藏在标题栏，选完置空以便重复选同一文件 */
const pickerInput = ref<HTMLInputElement | null>(null);

function openPicker() {
  pickerInput.value?.click();
}

function onPicked(e: Event) {
  const files = [...((e.target as HTMLInputElement).files ?? [])];
  (e.target as HTMLInputElement).value = '';
  if (files.length) {
    void importer.importFiles(files);
  }
}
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

const locationTitle = computed(() => {
  const view = store.view;
  if (view.kind === 'all') return '全部素材';
  if (view.kind === 'root') return '根目录素材';
  if (view.kind === 'uncategorized') return '未分类素材';
  if (view.kind === 'untagged') return '未标签素材';
  if (view.kind === 'trash') return '回收站';
  if (view.kind === 'tag' || view.kind === 'category') return view.name;
  return '';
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
    action: () => {
      if (o.orderBy !== store.query.orderBy || o.order !== store.query.order) store.setQuery({ orderBy: o.orderBy, order: o.order });
    },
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
        <Icon name="panelLeft" :size="16" />
      </button>
      <button class="bar-btn" title="后退" :disabled="!store.canGoBack" @click="store.goBack()">
        <Icon name="chevronLeft" :size="16" />
      </button>
      <button class="bar-btn" title="前进" :disabled="!store.canGoForward" @click="store.goForward()">
        <Icon name="chevronRight" :size="16" />
      </button>

      <nav v-if="breadcrumb" class="location crumbs">
        <template v-if="narrow">
          <!-- 窄屏只显示当前层级；祖先层级经侧栏抽屉导航 -->
          <span class="crumb current">{{ breadcrumb.segs.at(-1)?.name }}</span>
        </template>
        <template v-else>
          <button class="crumb" @click="store.setView({ kind: 'all' })">全部素材</button>
          <template v-for="(seg, i) in breadcrumb.segs" :key="seg.path">
            <Icon name="chevronRight" :size="12" class="sep" />
            <button class="crumb" :class="{ current: i === breadcrumb.segs.length - 1 }" @click="store.setView({ kind: breadcrumb.kind, path: seg.path })">
              {{ seg.name }}
            </button>
          </template>
        </template>
      </nav>
      <span v-else class="location title">{{ locationTitle }}</span>
      <TrashToolbarAction v-if="store.isTrash" />

      <span v-if="store.selection.length" class="selected-count">已选 {{ store.selection.length }} 项</span>

      <!-- 局域网标识：来源区分是安全与认知底线（不可省略）。常规布局落在侧栏库名按钮上
           （「库名 [局域网]」，见 LibraryDropdown）；侧栏隐藏时由这条紧凑徽标兜住。 -->
      <span v-if="connection.isPeer.value && !store.sidebarVisible" class="remote-chip" :title="remoteChipTitle">
        <Icon name="globe" :size="12" />
        <span>局域网</span>
      </span>
    </div>

    <div class="spacer" />

    <div class="group right">
      <button
        v-if="hasUnlockTicket()"
        class="bar-btn relock"
        aria-label="重新锁定全部内容"
        :title="`当前窗口已解锁，点击重新锁定全部内容（${isMac ? '⌘' : 'Ctrl'} + Shift + L）`"
        @click="taxonomy.relockAll()"
      >
        <Icon name="unlock" :size="15" />
        <span>重新锁定</span>
      </button>
      <button
        v-else-if="taxonomy.unlockTarget && !store.lockedView"
        class="bar-btn"
        title="解锁全部内容"
        aria-label="解锁全部内容"
        @click="taxonomy.lockDialog = { mode: 'unlock', ...taxonomy.unlockTarget }"
      >
        <Icon name="lock" :size="15" />
      </button>
      <div v-if="!narrow" class="view-tools">
        <button
          class="bar-btn layout-toggle"
          :title="store.squareGrid ? '切换到自适应布局' : '切换到等大网格'"
          aria-label="等大网格"
          :aria-pressed="store.squareGrid"
          @click="store.squareGrid = !store.squareGrid"
        >
          <Icon :name="store.squareGrid ? 'all' : 'justified'" :size="15" />
        </button>
        <input
          class="thumb-size"
          :title="`缩略图尺寸 · ${store.thumbSize} px（Alt + 滚轮）`"
          type="range"
          min="120"
          max="280"
          step="8"
          aria-label="缩略图尺寸"
          :value="store.thumbSize"
          @input="store.setUserThumbSize(($event.target as HTMLInputElement).valueAsNumber)"
        />
      </div>

      <!-- 上传（文件选择器）：仅浏览器/手机端显示——Electron 桌面端有拖拽导入，只读查看不可写 -->
      <button v-if="!hasShell && !store.viewerMode" class="bar-btn" title="导入文件" @click="openPicker">
        <Icon name="upload" :size="14" />
      </button>
      <input v-if="!hasShell && !store.viewerMode" ref="pickerInput" type="file" multiple class="file-picker" @change="onPicked" />

      <!-- 重新扫描：仅浏览器端显示——Electron 端走侧栏文件夹树右键菜单，只读查看不可写 -->
      <button v-if="!hasShell && !store.viewerMode" class="bar-btn" title="重新扫描素材库（收敛监听漏事件）" @click="rescanFiles()">
        <Icon name="refresh" :size="14" />
      </button>

      <button
        class="bar-btn filter-btn"
        :class="{ active: store.filterBarVisible || store.hasActiveFilters }"
        title="筛选工具列"
        @click="store.toggleFilterBar()"
      >
        <Icon name="filter" :size="14" />
      </button>

      <button class="bar-btn sort-btn" :disabled="!!store.ranked" :title="store.ranked ? '按搜索结果排序' : `排序：${currentSortLabel}`" @click="openSortMenu">
        <Icon name="arrowUpDown" :size="14" />
      </button>

      <SearchBox v-if="!narrow" />

      <!-- 窄屏：搜索框退化为按钮，点开浮层输入 -->
      <button v-if="narrow" class="bar-btn mobile-search-btn" title="搜索" @click="openMobileSearch">
        <Icon name="search" :size="14" />
      </button>

      <button
        v-if="!narrow && store.sidebarVisible"
        class="bar-btn"
        :title="store.inspectorVisible ? '隐藏检查器' : '显示检查器'"
        :aria-pressed="store.inspectorVisible"
        @click="store.inspectorVisible = !store.inspectorVisible"
      >
        <Icon name="panelRight" :size="15" />
      </button>
      <button class="bar-btn settings-btn" title="设置" @click="emit('open-settings')">
        <Icon name="settings" :size="14" />
      </button>
    </div>

    <!-- 窄屏搜索浮层：占顶栏宽度的搜索框在窄屏退化为按钮后的展开形态 -->
    <div v-if="mobileSearchOpen" class="mobile-search-mask" @click="closeMobileSearch">
      <div class="mobile-search-bar" @click.stop>
        <SearchBox ref="mobileSearchInput" @done="closeMobileSearch" />
        <button class="bar-btn" title="关闭" @click="closeMobileSearch"><Icon name="close" :size="14" /></button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.titlebar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-1);
  -webkit-app-region: drag;
  container-type: inline-size;
}

/* 交互控件退出拖拽区域 */
.titlebar button,
.titlebar input,
.titlebar select,
.titlebar .search-box {
  -webkit-app-region: no-drag;
}

/* 窄屏搜索浮层：遮罩整屏（盖住抽屉/预览），搜索条靠顶部 */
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
.view-tools {
  display: flex;
  align-items: center;
  flex: none;
  gap: 4px;
  padding-right: 12px;
  border-right: 1px solid var(--border);
  color: var(--fg-1);
  -webkit-app-region: no-drag;
}
.thumb-size {
  width: clamp(64px, 10cqw, 112px);
  height: 18px;
  cursor: pointer;
  accent-color: var(--accent);
}
@container (max-width: 820px) {
  .group.right .search-box {
    width: 160px;
  }
}
@container (max-width: 640px) {
  .thumb-size {
    display: none;
  }
  .view-tools {
    padding-right: 4px;
  }
}
@container (max-width: 660px) {
  .selected-count {
    display: none;
  }
  .group.right .search-box {
    width: 140px;
  }
}
@container (max-width: 550px) {
  .group.right .search-box {
    width: 110px;
  }
  .group.left :deep(.trash-clear span),
  .group.right :deep(kbd) {
    display: none;
  }
}

.group {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

/* 上传文件选择器：仅作 click 触发器，不参与布局 */
.file-picker {
  display: none;
}

/* 侧栏隐藏时标题栏通栏：macOS 左端避开窗口左上角的原生红绿灯 */
.titlebar.reserve-traffic {
  padding-left: 78px;
}

/* 侧栏隐藏时标题栏通栏：右端避开 fixed 在窗口右上角的自绘窗口控制（3 × 42px + 间隙） */
.titlebar.reserve-controls {
  padding-right: 130px;
}

.group.right {
  flex: 0 0 auto;
  gap: 6px;
}

@container (max-width: 550px) {
  .group.right {
    gap: 2px;
  }
  .crumbs .crumb:not(.current),
  .crumbs .sep {
    display: none;
  }
}

.spacer {
  flex: 1;
}
.bar-btn {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--fg-1);
}

@media (hover: hover) {
  .bar-btn:hover {
    background: var(--bg-3);
    color: var(--fg-0);
  }
}

.bar-btn:disabled {
  opacity: 0.35;
  background: transparent;
  color: var(--fg-1);
  cursor: default;
}

.bar-btn.active {
  color: var(--accent);
}

.bar-btn.relock {
  color: #efbd72;
  background: #efbd7212;
}
.relock span {
  display: none;
}
@container (min-width: 840px) {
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
  margin-left: 4px;
  font-size: 13px;
  white-space: nowrap;
}

.title {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
}

.crumbs {
  display: flex;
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
  .crumb:hover {
    background: var(--bg-3);
    color: var(--fg-0);
  }
}

.crumb.current {
  color: var(--fg-0);
  font-weight: 600;
}

.sep {
  color: var(--fg-1);
}

.selected-count {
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
</style>
