<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useLibraryStore } from '@/domains/library';
import { addCategoryToSelected, addTagToSelected, refreshCache, rescanFiles } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { loadJSON, saveJSON, STORAGE_KEYS } from '@/shared/lib/persist';
import { hasShell, isMac, shell } from '@/shared/lib/platform';
import { isItemsDrag, itemsDragOver, readItemsDrop, filesDragOver, droppedEntries } from '@/shared/lib/dnd';
import Icon from '@/shared/ui/Icon.vue';
import FolderTreeNode from './FolderTreeNode.vue';
import LibraryDropdown from './LibraryDropdown.vue';
import PromptDialog from '@/shared/ui/PromptDialog.vue';
import LockDialog from './LockDialog.vue';
import TaxonomyRow from './TaxonomyRow.vue';
import { useImporterStore } from '@/domains/import';
import type { FolderNode } from '@/shared/types';

const store = useLibraryStore();
const taxonomy = useTaxonomyStore();
const importer = useImporterStore();
const menu = useContextMenu();

/** 库名位置：macOS 壳层顶条左侧让给原生红绿灯，库名留在正文首行（触屏经 body.touch 上移，见样式）；
 *  其余平台（Windows/Linux/浏览器）顶条没有窗口控件，库名占住左上角空位，正文整体上移 */
const libInHead = !hasShell || !isMac;

// 三个分区的折叠态（点分区标题收起/展开，v-show 保留树节点内部的展开/编辑状态）
const collapsed = reactive({ folder: false, category: false, tag: false, ...loadJSON(STORAGE_KEYS.sidebarCollapsed, {}) });
watch(collapsed, (value) => saveJSON(STORAGE_KEYS.sidebarCollapsed, value));

// ---- 底栏筛选框（Eagle 式）：按小写子串过滤文件夹树/分类/标签；树侧的祖先链处理在 FolderTreeNode ----
const navFilter = ref('');
const navKeyword = computed(() => navFilter.value.trim().toLowerCase());

const filteredCategories = computed(() =>
  navKeyword.value ? taxonomy.categories.filter((c) => c.name.toLowerCase().includes(navKeyword.value)) : taxonomy.categories,
);
const filteredTags = computed(() => (navKeyword.value ? taxonomy.tagList.filter((t) => t.name.toLowerCase().includes(navKeyword.value)) : taxonomy.tagList));

/** 文件夹树是否存在匹配（空态提示用；树节点的可见性判断在 FolderTreeNode 内） */
const hasFolderMatch = computed(() => {
  const walk = (nodes: FolderNode[]): boolean => nodes.some((n) => n.name.toLowerCase().includes(navKeyword.value) || walk(n.children));
  return walk(taxonomy.folders?.children ?? []);
});
const noNavMatch = computed(() => !!navKeyword.value && !hasFolderMatch.value && !filteredCategories.value.length && !filteredTags.value.length);

/** 顶部拖拽条双击切换最大化（与 TitleBar 一致；条内无交互控件，无需排除判断） */
function onHeadDblClick() {
  void shell.toggleMaximizeWindow();
}

const showCreateFolder = ref(false);
const showCreateCategory = ref(false);
const showCreateTag = ref(false);
const showRenameTag = ref(false);
const renameTarget = ref('');
const showRenameCategory = ref(false);

function createRootFolder(name: string) {
  showCreateFolder.value = false;
  void taxonomy.folderCreate('', name);
}

function createRootCategory(name: string) {
  showCreateCategory.value = false;
  void taxonomy.categoryCreate(name);
}

function submitRenameCategory(newName: string) {
  showRenameCategory.value = false;
  void taxonomy.categoryRename(renameTarget.value, newName);
}

/** 分类行「重命名」：记住目标名并弹输入框（TaxonomyRow 发来） */
function startRenameCategory(name: string) {
  renameTarget.value = name;
  showRenameCategory.value = true;
}

function createTag(name: string) {
  showCreateTag.value = false;
  void taxonomy.tagCreate(name);
}

function submitRenameTag(newName: string) {
  showRenameTag.value = false;
  void taxonomy.tagRename(renameTarget.value, newName);
}

/** 标签行「重命名」：记住目标名并弹输入框（TaxonomyRow 发来） */
function startRenameTag(name: string) {
  renameTarget.value = name;
  showRenameTag.value = true;
}

/** 树空白处右键：新建根节点 / 整库刷新缓存 */
function onTreeContextMenu(e: MouseEvent) {
  if (store.viewerMode) return;
  if (store.limitedWrite) {
    menu.open([{ label: '新建文件夹', action: () => (showCreateFolder.value = true) }], e);
    return;
  }
  menu.open(
    [
      { label: '新建文件夹', action: () => (showCreateFolder.value = true) },
      {
        label: '重新扫描（整库）',
        title: '重新遍历全部文件，拾取监听漏掉的新增/删除（不重建已有缓存）',
        action: () => void rescanFiles(),
      },
      {
        label: '刷新缓存（整库）',
        title: '修复全部素材缺失的宽高/缩略图/调色板，并清除源文件已删除的残留条目',
        action: () => void refreshCache('library', undefined, '整库'),
      },
    ],
    e,
  );
}

// ---- 素材拖入（网格 → 分类/标签行）：容器级委托 + 单高亮键，enter/leave 计数防子元素间闪烁 ----
const dropDepth = reactive<Record<string, number>>({});
const dropKey = ref<string | null>(null);

type DropKind = 'category' | 'tag';

function rowKey(kind: DropKind, name: string) {
  return `${kind}:${name}`;
}

function onTreeDragEnter(kind: DropKind, e: DragEvent) {
  if (store.editLocked || !isItemsDrag(e)) {
    return;
  }
  const row = (e.target as HTMLElement).closest('.tax-row');
  if (!row) {
    return;
  }
  const key = rowKey(kind, row.getAttribute('data-name') ?? '');
  dropDepth[key] = (dropDepth[key] ?? 0) + 1;
  dropKey.value = key;
}

function onTreeDragLeave(kind: DropKind, e: DragEvent) {
  const row = (e.target as HTMLElement).closest('.tax-row');
  if (!row) {
    return;
  }
  const key = rowKey(kind, row.getAttribute('data-name') ?? '');
  dropDepth[key] = Math.max(0, (dropDepth[key] ?? 0) - 1);
  if ((dropDepth[key] ?? 0) === 0 && dropKey.value === key) {
    dropKey.value = null;
  }
}

function onTreeDragOver(e: DragEvent) {
  // 只读查看（局域网 viewer）：拖拽移动素材即写操作,不允许放置
  if (store.editLocked) {
    return;
  }
  itemsDragOver(e);
}

function onTreeDrop(kind: DropKind, e: DragEvent) {
  dropKey.value = null;
  for (const k of Object.keys(dropDepth)) {
    dropDepth[k] = 0;
  }
  const row = (e.target as HTMLElement).closest('.tax-row');
  if (store.editLocked || !row || !readItemsDrop(e)) {
    return;
  }
  const name = row.getAttribute('data-name');
  if (!name) {
    return;
  }
  if (kind === 'category') {
    void addCategoryToSelected(name);
  } else {
    void addTagToSelected(name);
  }
}

function onCategoryContextMenu(e: MouseEvent) {
  if (store.editLocked) {
    return;
  }
  menu.open([{ label: '新建分类', action: () => (showCreateCategory.value = true) }], e);
}

// ---- 外部文件/文件夹拖入文件夹树：树空白处落库根（结构化导入，目录树重建）；
//  节点行上的 drop 由 FolderTreeNode 自行处理（导入到该节点）----
function onFolderTreeDragOver(e: DragEvent) {
  if (!store.viewerMode) {
    filesDragOver(e);
  }
}

function onFolderTreeDrop(e: DragEvent) {
  if (store.viewerMode) return;
  const entries = droppedEntries(e);
  const files = e.dataTransfer?.files ? [...e.dataTransfer.files] : [];
  if (entries.length === 0 && files.length === 0) {
    return;
  }
  e.stopPropagation();
  void importer.importEntries(entries, '', files);
}
</script>

<template>
  <aside class="sidebar" :class="{ 'lib-in-head': libInHead }">
    <!-- 顶部拖拽条：侧栏色块通高到窗口上沿；macOS 原生红绿灯压在本条左侧；右端为侧栏开关 -->
    <div class="sidebar-head" @dblclick="onHeadDblClick">
      <!-- 库名：macOS 顶条左侧被红绿灯占用（name 留正文首行），其余平台与触屏上移到本条左上角 -->
      <LibraryDropdown v-if="hasShell" class="in-head" />
      <div v-else class="library-name in-head static">
        <Icon name="library" />
        <span class="lib-text">{{ store.library?.name ?? 'hawk' }}</span>
      </div>
      <button class="panel-toggle" title="侧栏与检查器" @click="store.toggleSidebar()" @dblclick.stop>
        <Icon name="panelLeft" :size="16" />
      </button>
    </div>
    <div class="sidebar-body">
      <LibraryDropdown v-if="hasShell" class="in-body" />
      <div v-else class="library-name in-body static">
        <Icon name="library" />
        <span class="lib-text">{{ store.library?.name ?? 'hawk' }}</span>
      </div>

      <button class="entry" :class="{ active: store.view.kind === 'all' }" @click="store.setView({ kind: 'all' })">
        <Icon name="all" />
        <span class="label">全部素材</span>
        <span class="count">{{ taxonomy.allCount }}</span>
      </button>

      <button class="entry" :class="{ active: store.view.kind === 'root' }" @click="store.setView({ kind: 'root' })">
        <Icon name="home" />
        <span class="label">根目录素材</span>
        <span class="count">{{ taxonomy.rootCount }}</span>
      </button>

      <button class="entry" :class="{ active: store.view.kind === 'uncategorized' }" @click="store.setView({ kind: 'uncategorized' })">
        <Icon name="inbox" />
        <span class="label">未分类素材</span>
        <span class="count">{{ taxonomy.uncategorizedCount }}</span>
      </button>

      <button class="entry" :class="{ active: store.view.kind === 'untagged' }" @click="store.setView({ kind: 'untagged' })">
        <Icon name="tagOff" />
        <span class="label">未标签素材</span>
        <span class="count">{{ taxonomy.untaggedCount }}</span>
      </button>

      <button class="entry" :class="{ active: store.view.kind === 'trash' }" @click="store.setView({ kind: 'trash' })">
        <Icon name="trash" />
        <span class="label">回收站</span>
        <span class="count">{{ taxonomy.trashTotal }}</span>
      </button>

      <div v-show="!navKeyword || hasFolderMatch" class="section" @click="!navKeyword && (collapsed.folder = !collapsed.folder)">
        <button class="section-title" :aria-expanded="!!navKeyword || !collapsed.folder">
          <Icon v-if="!navKeyword" name="chevronRight" :size="12" class="chev" :class="{ open: !collapsed.folder }" />
          文件夹
          <span v-if="navKeyword" class="count">{{ taxonomy.flatFolders.filter((f) => f.label.toLowerCase().includes(navKeyword)).length }}</span>
        </button>
        <button v-if="!store.viewerMode" class="add" title="新建文件夹" @click.stop="showCreateFolder = true"><Icon name="plus" :size="14" /></button>
      </div>
      <div
        v-show="navKeyword ? !!hasFolderMatch : !collapsed.folder"
        class="tree folder-tree"
        @contextmenu.prevent="onTreeContextMenu"
        @dragover="onFolderTreeDragOver"
        @drop="onFolderTreeDrop"
      >
        <FolderTreeNode v-for="node in taxonomy.folders?.children ?? []" :key="node.path" :node="node" :depth="0" :filter="navKeyword" />
      </div>

      <div v-show="!navKeyword || filteredCategories.length" class="section" @click="!navKeyword && (collapsed.category = !collapsed.category)">
        <button class="section-title" :aria-expanded="!!navKeyword || !collapsed.category">
          <Icon v-if="!navKeyword" name="chevronRight" :size="12" class="chev" :class="{ open: !collapsed.category }" />
          分类
          <span v-if="navKeyword" class="count">{{ filteredCategories.length }}</span>
        </button>
        <button v-if="!store.editLocked" class="add" title="新建分类" @click.stop="showCreateCategory = true"><Icon name="plus" :size="14" /></button>
      </div>
      <div
        v-show="navKeyword ? !!filteredCategories.length : !collapsed.category"
        class="tree"
        @contextmenu.prevent="onCategoryContextMenu"
        @dragenter="onTreeDragEnter('category', $event)"
        @dragleave="onTreeDragLeave('category', $event)"
        @dragover="onTreeDragOver"
        @drop="onTreeDrop('category', $event)"
      >
        <TaxonomyRow
          v-for="category in filteredCategories"
          :key="category.name"
          kind="category"
          :name="category.name"
          :count="category.count"
          :active="store.view.kind === 'category' && store.view.name === category.name"
          :drop-target="dropKey === rowKey('category', category.name)"
          @rename="startRenameCategory"
        />
      </div>

      <div v-show="!navKeyword || filteredTags.length" class="section" @click="!navKeyword && (collapsed.tag = !collapsed.tag)">
        <button class="section-title" :aria-expanded="!!navKeyword || !collapsed.tag">
          <Icon v-if="!navKeyword" name="chevronRight" :size="12" class="chev" :class="{ open: !collapsed.tag }" />
          标签
          <span v-if="navKeyword" class="count">{{ filteredTags.length }}</span>
        </button>
        <button v-if="!store.editLocked" class="add" title="新建标签" @click.stop="showCreateTag = true"><Icon name="plus" :size="14" /></button>
      </div>
      <div
        v-show="navKeyword ? !!filteredTags.length : !collapsed.tag"
        class="tags"
        @dragenter="onTreeDragEnter('tag', $event)"
        @dragleave="onTreeDragLeave('tag', $event)"
        @dragover="onTreeDragOver"
        @drop="onTreeDrop('tag', $event)"
      >
        <TaxonomyRow
          v-for="tag in filteredTags"
          :key="tag.name"
          kind="tag"
          :name="tag.name"
          :count="tag.count"
          :active="store.view.kind === 'tag' && store.view.name === tag.name"
          :drop-target="dropKey === rowKey('tag', tag.name)"
          @rename="startRenameTag"
        />
      </div>

      <div v-if="noNavMatch" class="nav-filter-empty">无匹配项</div>
    </div>

    <!-- 底栏筛选框：固定在侧栏底部，不随分区列表滚动；清空沿用 type=search 的原生 ×（与顶栏搜索框一致） -->
    <div class="nav-filter">
      <Icon name="filter" :size="12" />
      <input v-model="navFilter" type="search" placeholder="筛选文件夹、分类、标签" aria-label="筛选侧栏" @keydown.esc.prevent="navFilter = ''" />
    </div>
  </aside>

  <PromptDialog v-if="showCreateFolder" title="新建文件夹" placeholder="文件夹名称" @confirm="createRootFolder" @cancel="showCreateFolder = false" />
  <LockDialog
    v-if="taxonomy.lockDialog"
    :mode="taxonomy.lockDialog.mode"
    :dimension="taxonomy.lockDialog.dimension"
    :name="taxonomy.lockDialog.name"
    @close="taxonomy.lockDialog = null"
  />
  <PromptDialog v-if="showCreateCategory" title="新建分类" placeholder="分类名称" @confirm="createRootCategory" @cancel="showCreateCategory = false" />
  <PromptDialog
    v-if="showRenameCategory"
    title="重命名分类"
    :default-value="renameTarget"
    @confirm="submitRenameCategory"
    @cancel="showRenameCategory = false"
  />
  <PromptDialog v-if="showCreateTag" title="新建标签" placeholder="标签名称" @confirm="createTag" @cancel="showCreateTag = false" />
  <PromptDialog v-if="showRenameTag" title="重命名标签" :default-value="renameTarget" @confirm="submitRenameTag" @cancel="showRenameTag = false" />
</template>

<style scoped>
.sidebar {
  display: flex;
  flex-direction: column;
  background: var(--bg-1);
  border-right: 1px solid var(--border);
  overflow: hidden;
}

.sidebar-head {
  flex: none;
  height: 40px;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0 8px;
  -webkit-app-region: drag;
}

/* 侧栏开关：可见时在本条右端（激活态）；条在拖拽区内，按钮须退出拖拽 */
.panel-toggle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--accent);
  -webkit-app-region: no-drag;
}

@media (hover: hover) {
  .panel-toggle:hover {
    background: var(--bg-3);
  }
}

.sidebar-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  /* 恒定预留滚动条槽位：展开长列表时滚动条出现/消失不再挤压内容宽度（否则整栏跳变 8px） */
  scrollbar-gutter: stable;
  padding: 6px 0 8px;
}

/* 滚动容器的子项不参与压缩：.folder-tree 的 min-height 会覆盖 flex 项的自动最小尺寸，
   窗口高度不足时树被压扁、行内容溢出压到下面的「分类/标签」分区上（应改为整体滚动） */
.sidebar-body > * {
  flex: none;
}

.library-name {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 8px 8px;
  padding: 5px 6px;
  font-weight: 600;
  border: none;
  border-radius: 5px;
  background: transparent;
  text-align: left;
  /* 顶条内实例（触屏）须退出拖拽区 */
  -webkit-app-region: no-drag;
}

/* 正文实例收缩到内容宽度，避免整行空白也触发素材库按钮；长名称受最大宽度约束并省略 */
.library-name.in-body {
  align-self: flex-start;
  max-width: calc(100% - 16px);
}

/* 顶条内实例默认隐藏（macOS 红绿灯占位）；非 macOS 平台与触屏显示并与开关同排。
   按钮仅覆盖实际内容，剩余空白留给窗口拖拽；margin-right:auto 将侧栏开关推到右端 */
.library-name.in-head {
  display: none;
}

/* Windows/Linux：6px 顶条内边距 + 6px 按钮内边距，与正文入口的 12px 左缘对齐；
   macOS 保留正文布局，不走这条规则 */
.lib-in-head .sidebar-head {
  padding-left: 6px;
}

.lib-in-head .library-name.in-head,
body.touch .library-name.in-head {
  display: flex;
  flex: 0 1 auto;
  min-width: 0;
  margin: 0 auto 0 0;
  padding: 4px 6px;
}

.lib-in-head .library-name.in-body,
body.touch .library-name.in-body {
  display: none;
}

@media (hover: hover) {
  .library-name:hover {
    background: var(--bg-2);
  }
}

.library-name.static {
  cursor: default;
}

.lib-text {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.section {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px 4px;
  color: var(--fg-1);
  font-size: 12px;
  cursor: pointer;
}

.section-title {
  flex: 1;
  padding: 4px 0;
  background: transparent;
  border: none;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 5px;
}
.section-title:hover {
  color: var(--fg-0);
  background: transparent;
}
.nav-filter input[type='search'] {
  color-scheme: dark;
}

/* 文件夹树空态仍有可拖入高度（外部文件夹拖入 → 结构化导入到库根） */
.folder-tree {
  min-height: 12px;
}

.chev {
  transition: transform 0.1s;
}

.chev.open {
  transform: rotate(90deg);
}

.add {
  padding: 0 6px;
  border: none;
  background: transparent;
  color: var(--fg-1);
  line-height: 1.2;
}

@media (hover: hover) {
  .add:hover {
    color: var(--accent);
    background: transparent;
  }
}

.entry {
  border: none;
  background: transparent;
  text-align: left;
  min-height: 30px;
  margin-left: 6px;
  border-radius: 5px;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  cursor: pointer;
}

@media (hover: hover) {
  .entry:hover {
    background: var(--bg-2);
  }
}

.entry.active {
  /* Eagle 式选中高亮:暗灰微亮(--bg-3),不用亮色 accent */
  background: var(--bg-3);
  color: #fff;
}

.entry.active .count {
  color: #fff;
  font-weight: 600;
}

.label {
  flex: 1;
}

.count {
  font-size: 11px;
  color: var(--fg-1);
}

/* ---- 底栏筛选框：Eagle 式，固定在侧栏底部 ---- */
.nav-filter {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 4px 8px 8px;
  padding: 0 8px;
  height: 28px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-2);
  color: var(--fg-1);
}

.nav-filter:focus-within {
  border-color: var(--accent);
}

.nav-filter input {
  flex: 1;
  min-width: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--fg-0);
  font-size: 12px;
}

/* 保持输入框在聚焦时不重复 accent 边框（全局 input:focus 规则） */
.nav-filter input:focus {
  border-color: transparent;
}

.nav-filter-empty {
  padding: 12px;
  font-size: 12px;
  color: var(--fg-1);
  text-align: center;
}
</style>
