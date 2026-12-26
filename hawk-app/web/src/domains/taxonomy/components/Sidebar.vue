<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useLibraryStore } from '@/domains/library';
import { refreshCache, rescanFiles } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { loadJSON, saveJSON, STORAGE_KEYS } from '@/shared/lib/persist';
import { hasShell, isMac, shell } from '@/shared/lib/platform';
import { filesDragOver, droppedEntries } from '@/shared/lib/dnd';
import { useQuickAccessStore } from '../quickAccess';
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
const quick = useQuickAccessStore();
const importer = useImporterStore();
const menu = useContextMenu();

const entries = [
  { kind: 'all', label: '全部素材', icon: 'all', count: 'allCount' },
  { kind: 'root', label: '根目录', icon: 'home', count: 'rootCount' },
  { kind: 'uncategorized', label: '未分类', icon: 'inbox', count: 'uncategorizedCount' },
  { kind: 'untagged', label: '无标签', icon: 'tagOff', count: 'untaggedCount' },
  { kind: 'trash', label: '回收站', icon: 'trash', count: 'trashTotal' },
] as const;

// 分区折叠态（点分区标题收起/展开，v-show 保留树节点内部的展开/编辑状态）
const collapsed = reactive({ quick: false, folder: false, category: false, tag: false, ...loadJSON(STORAGE_KEYS.sidebarCollapsed, {}) });
watch(collapsed, (value) => saveJSON(STORAGE_KEYS.sidebarCollapsed, value));

// 固定项只沿当前可见的路径查找。父目录重新上锁时，即使旧树还在内存里也不展示其子目录。
function findVisibleFolder(path: string) {
  let node = taxonomy.folders;
  for (const part of path.split('/')) {
    if (!node || (taxonomy.isLocked('folder', node.path) && !taxonomy.isUnlocked('folder', node.path))) return;
    node = node.children.find((child) => child.name === part) ?? null;
  }
  return node;
}

type Shortcut = { kind: 'folder'; name: string; node: FolderNode } | { kind: 'category' | 'tag'; name: string; count: number };
const shortcuts = computed(() => {
  const result: Shortcut[] = [];
  for (const { kind, name } of quick.pins) {
    if (kind === 'folder') {
      const node = findVisibleFolder(name);
      if (node) result.push({ kind, name, node });
    } else {
      const list = kind === 'category' ? taxonomy.categories : taxonomy.tagList;
      const item = list.find((entry) => entry.name === name);
      if (item) result.push({ kind, name, count: item.count });
    }
  }
  return result;
});

// ---- 底栏筛选框（Eagle 式）：按小写子串过滤文件夹树/分类/标签；树侧的祖先链处理在 FolderTreeNode ----
const navFilter = ref('');
const navKeyword = computed(() => navFilter.value.trim().toLowerCase());

const filteredCategories = computed(() =>
  navKeyword.value ? taxonomy.categories.filter((c) => c.name.toLowerCase().includes(navKeyword.value)) : taxonomy.categories,
);
const filteredTags = computed(() => (navKeyword.value ? taxonomy.tagList.filter((t) => t.name.toLowerCase().includes(navKeyword.value)) : taxonomy.tagList));

const folderMatches = computed(() => taxonomy.flatFolders.filter((f) => f.path && f.label.toLowerCase().includes(navKeyword.value)).length);
const noNavMatch = computed(() => !!navKeyword.value && !folderMatches.value && !filteredCategories.value.length && !filteredTags.value.length);

/** 顶部拖拽条双击切换最大化，库选择与面板按钮各自阻止双击冒泡。 */
function onHeadDblClick() {
  void shell.toggleMaximizeWindow();
}

const showCreateFolder = ref(false);
const showCreateCategory = ref(false);
const showCreateTag = ref(false);
const showRenameTag = ref(false);
const renameTarget = ref('');
const showRenameCategory = ref(false);

watch(
  () => taxonomy.visibilityRevision,
  () => {
    navFilter.value = '';
    showRenameTag.value = false;
    showRenameCategory.value = false;
    renameTarget.value = '';
  },
  { flush: 'sync' },
);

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
        action: () => void rescanFiles(),
      },
      {
        label: '刷新缓存（整库）',
        action: () => void refreshCache('library', undefined, '整库'),
      },
    ],
    e,
  );
}

function onCategoryContextMenu(e: MouseEvent) {
  if (store.editLocked) {
    return;
  }
  menu.open([{ label: '新建分类', action: () => (showCreateCategory.value = true) }], e);
}

// ---- 外部文件/文件夹拖入文件夹树：分区标题和树空白处落库根（结构化导入，目录树重建）；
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
  <aside class="sidebar" aria-label="素材库导航">
    <div class="sidebar-head" :class="{ mac: hasShell && isMac }" @dblclick="onHeadDblClick">
      <LibraryDropdown />
      <button class="panel-toggle" title="侧栏与检查器" aria-label="收起侧栏与检查器" @click="store.toggleSidebar()" @dblclick.stop>
        <Icon name="panelLeft" :size="17" />
      </button>
    </div>
    <div class="sidebar-body">
      <button
        v-for="entry in entries"
        :key="entry.kind"
        class="entry nav-row"
        :class="{ active: store.view.kind === entry.kind }"
        :aria-current="store.view.kind === entry.kind ? 'page' : undefined"
        @click="store.setView({ kind: entry.kind })"
      >
        <Icon :name="entry.icon" :size="16" class="nav-icon" />
        <span class="label">{{ entry.label }}</span>
        <span class="count">{{ taxonomy[entry.count] || '' }}</span>
      </button>

      <template v-if="!navKeyword && shortcuts.length">
        <div class="section" @click="collapsed.quick = !collapsed.quick">
          <button class="section-title" :aria-expanded="!collapsed.quick">
            <Icon name="chevronRight" :size="12" class="chev" :class="{ open: !collapsed.quick }" />
            快速访问
          </button>
        </div>
        <div v-show="!collapsed.quick" class="tree quick-access">
          <template v-for="item in shortcuts" :key="item.kind + ':' + item.name">
            <FolderTreeNode v-if="item.kind === 'folder'" :node="item.node" :depth="0" shortcut />
            <TaxonomyRow
              v-else
              :kind="item.kind"
              :name="item.name"
              :count="item.count"
              @rename="item.kind === 'tag' ? startRenameTag($event) : startRenameCategory($event)"
            />
          </template>
        </div>
      </template>

      <div
        v-show="!navKeyword || folderMatches"
        class="section"
        @click="!navKeyword && (collapsed.folder = !collapsed.folder)"
        @contextmenu.prevent="onTreeContextMenu"
        @dragover="onFolderTreeDragOver"
        @drop="onFolderTreeDrop"
      >
        <button class="section-title" :disabled="!!navKeyword" :aria-expanded="!!navKeyword || !collapsed.folder">
          <Icon v-if="!navKeyword" name="chevronRight" :size="12" class="chev" :class="{ open: !collapsed.folder }" />
          文件夹
          <span v-if="navKeyword" class="count">{{ folderMatches }}</span>
        </button>
        <button v-if="!store.viewerMode" class="add" title="新建文件夹" @click.stop="showCreateFolder = true"><Icon name="plus" :size="15" /></button>
      </div>
      <div
        v-show="navKeyword ? !!folderMatches : !collapsed.folder"
        class="tree folder-tree"
        @contextmenu.prevent="onTreeContextMenu"
        @dragover="onFolderTreeDragOver"
        @drop="onFolderTreeDrop"
      >
        <FolderTreeNode v-for="node in taxonomy.folders?.children ?? []" :key="node.path" :node="node" :depth="0" :filter="navKeyword" />
      </div>

      <div
        v-show="!navKeyword || filteredCategories.length"
        class="section"
        @click="!navKeyword && (collapsed.category = !collapsed.category)"
        @contextmenu.prevent="onCategoryContextMenu"
      >
        <button class="section-title" :disabled="!!navKeyword" :aria-expanded="!!navKeyword || !collapsed.category">
          <Icon v-if="!navKeyword" name="chevronRight" :size="12" class="chev" :class="{ open: !collapsed.category }" />
          分类
          <span v-if="navKeyword" class="count">{{ filteredCategories.length }}</span>
        </button>
        <button v-if="!store.editLocked" class="add" title="新建分类" @click.stop="showCreateCategory = true"><Icon name="plus" :size="15" /></button>
      </div>
      <div v-show="navKeyword ? !!filteredCategories.length : !collapsed.category" class="tree" @contextmenu.prevent="onCategoryContextMenu">
        <TaxonomyRow
          v-for="category in filteredCategories"
          :key="category.name"
          kind="category"
          :name="category.name"
          :count="category.count"
          @rename="startRenameCategory"
        />
      </div>

      <div v-show="!navKeyword || filteredTags.length" class="section" @click="!navKeyword && (collapsed.tag = !collapsed.tag)">
        <button class="section-title" :disabled="!!navKeyword" :aria-expanded="!!navKeyword || !collapsed.tag">
          <Icon v-if="!navKeyword" name="chevronRight" :size="12" class="chev" :class="{ open: !collapsed.tag }" />
          标签
          <span v-if="navKeyword" class="count">{{ filteredTags.length }}</span>
        </button>
        <button v-if="!store.editLocked" class="add" title="新建标签" @click.stop="showCreateTag = true"><Icon name="plus" :size="15" /></button>
      </div>
      <div v-show="navKeyword ? !!filteredTags.length : !collapsed.tag" class="tags">
        <TaxonomyRow v-for="tag in filteredTags" :key="tag.name" kind="tag" :name="tag.name" :count="tag.count" @rename="startRenameTag" />
      </div>

      <div v-if="noNavMatch" class="nav-filter-empty">无匹配项</div>
    </div>

    <!-- 底栏筛选框：固定在侧栏底部，不随分区列表滚动；清空沿用 type=search 的原生 ×（与顶栏搜索框一致） -->
    <label class="nav-filter">
      <Icon name="filter" :size="15" />
      <input v-model="navFilter" type="search" placeholder="筛选" aria-label="筛选侧栏" @keydown.esc.prevent="navFilter = ''" />
    </label>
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
  --row-height: 28px;
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--bg-1);
  border-right: 1px solid var(--border);
  overflow: hidden;
}

.sidebar-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  height: var(--chrome-height);
  padding: 0 10px 0 12px;
  -webkit-app-region: drag;
}

/* macOS 的第一行左侧留给原生窗口控件，库名独占第二行。 */
.sidebar-head.mac {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: var(--chrome-height) 34px;
  justify-items: start;
  gap: 0;
  height: auto;
}

.mac .panel-toggle {
  grid-row: 1;
  justify-self: end;
}

.panel-toggle,
.add {
  display: grid;
  place-items: center;
  flex: none;
  border: none;
  background: transparent;
  padding: 0;
  color: var(--fg-1);
}

.panel-toggle {
  width: 30px;
  height: 30px;
  color: var(--fg-0);
  -webkit-app-region: no-drag;
}

.sidebar-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
  padding: 4px 3px 10px 12px;
}

.sidebar-body > * {
  flex: none;
}

/* 导航、快速访问、目录树与标签沿用同一行高、选中态与计数列。 */
.sidebar-body :deep(.nav-row) {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: var(--row-height);
  padding: 0 8px;
  padding-left: var(--row-indent, 8px);
  margin-bottom: 1px;
  overflow: hidden;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--fg-0);
  text-align: left;
  line-height: 1.4;
  cursor: pointer;
}

.sidebar-body :deep(.nav-icon) {
  color: color-mix(in srgb, var(--fg-0) 65%, var(--fg-1));
}

.sidebar-body :deep(.label) {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.sidebar-body :deep(.count) {
  flex: none;
  color: var(--fg-1);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  font-weight: 400;
}

@media (hover: hover) {
  .panel-toggle:hover,
  .add:hover,
  .sidebar-body :deep(.nav-row:hover) {
    background: var(--hover);
    color: #fff;
  }
}

.sidebar-body :deep(.nav-row.active) {
  background: var(--selected);
  color: #fff;
}

.sidebar-body :deep(.nav-row.active .nav-icon),
.sidebar-body :deep(.nav-row.active .count) {
  color: var(--fg-0);
}

.sidebar-body :deep(.nav-row.drop-target) {
  background: color-mix(in srgb, var(--accent) 19%, transparent);
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}

.section {
  display: flex;
  align-items: center;
  color: var(--fg-1);
  font-size: 12px;
}

.tree:not(:empty) {
  margin-bottom: 10px;
}

.entry + .section {
  margin-top: 14px;
}

.section-title {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-height: var(--row-height);
  padding: 0 8px;
  border: none;
  background: transparent;
  font-weight: 600;
}

.section-title:enabled:hover {
  color: var(--fg-0);
}

.chev {
  order: 1;
  transition: transform 100ms ease;
}

.chev.open {
  transform: rotate(90deg);
}

.add {
  width: 26px;
  height: 24px;
  margin-right: 1px;
}

.tags,
.tree:not(.quick-access) {
  --row-indent: 16px;
}

.nav-filter {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  height: 30px;
  padding: 0 9px;
  margin: 6px 10px 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-0);
  color: var(--fg-1);
  cursor: text;
}

.nav-filter:focus-within {
  border-color: var(--accent);
  color: var(--fg-0);
}

.nav-filter input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--fg-0);
  font-size: 12px;
}

.nav-filter-empty {
  padding: 14px 8px;
  font-size: 12px;
  color: var(--fg-1);
  text-align: center;
}

body.touch .sidebar {
  --row-height: 40px;
}

body.touch .sidebar-body {
  padding-right: 12px;
  scrollbar-gutter: auto;
}

body.touch :is(.panel-toggle, .add) {
  width: 40px;
  height: 40px;
}

body.touch .nav-filter {
  height: 40px;
  margin-bottom: max(10px, env(safe-area-inset-bottom));
}

body.touch .nav-filter input {
  font-size: 16px;
}
</style>
