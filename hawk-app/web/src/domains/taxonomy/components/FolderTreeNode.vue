<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Directive } from 'vue';
import { useLibraryStore } from '@/domains/library';
import { moveSelectedToFolder, refreshCache, rescanFiles } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { useImporterStore } from '@/domains/import';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { isItemsDrag, itemsDragOver, readItemsDrop, isFilesDrag, filesDragOver, droppedEntries } from '@/shared/lib/dnd';
import { hasShell, shell, fileManagerName } from '@/shared/lib/platform';
import { useConnectionLabel } from '@/shared/connection';
import Icon from '@/shared/ui/Icon.vue';
import ConfirmDialog from '@/shared/ui/ConfirmDialog.vue';
import type { FolderNode } from '@/shared/types';
import { useQuickAccessStore } from '../quickAccess';

// 输入框自动聚焦指令（<script setup> 中以 vFocus 局部变量形式注册）
const vFocus: Directive<HTMLElement> = {
  mounted(el) {
    el.focus();
  },
};

const props = defineProps<{ node: FolderNode; depth: number; filter?: string; shortcut?: boolean }>();

const store = useLibraryStore();
const taxonomy = useTaxonomyStore();
const quick = useQuickAccessStore();
const importer = useImporterStore();
const menu = useContextMenu();
const { isLan } = useConnectionLabel();

const expanded = ref(props.depth < 1);
const editing = ref<false | 'rename' | 'create'>(false);
const editText = ref('');
/** 删除确认（应用内对话框，与清空回收站/重复图片等一致；不用原生 confirm） */
const deleteOpen = ref(false);

/** 全局列表隐藏标记（右键菜单文案与行尾 eyeOff 图标共用） */
const hidden = computed(() => taxonomy.isHidden('folder', props.node.path));

/** 锁（服务端强制）：被覆盖的文件夹点击时要求解锁；已解锁显示解锁图标 */
const locked = computed(() => taxonomy.isLocked('folder', props.node.path));
const unlocked = computed(() => taxonomy.isUnlocked('folder', props.node.path));
const canExpand = computed(() => !props.shortcut && (!locked.value || unlocked.value));

/** 覆盖本节点的锁条目（菜单改密/移除/锁定回去的定位；可能锁定的是祖先文件夹） */
const lockEntry = computed(() => taxonomy.coveringLock('folder', props.node.path));

function onClick() {
  // 锁定文件夹照常进入（可见性 A：树可见、内容需解锁）——内容区由 lockedView 驱动锁占位界面，
  // 误点时点别处即可离开，不弹模态框
  store.setView({ kind: 'folder', path: props.node.path });
}

/** 锁定菜单段（admin）：未锁→设锁；已锁→锁定回去/改密/移除 */
function lockMenuItems() {
  const entry = lockEntry.value;
  const relock = unlocked.value ? [{ label: '锁定回去', title: '重新隐藏本客户端的全部锁定内容（其他客户端不受影响）', action: () => taxonomy.relock() }] : [];
  if (store.role !== 'admin') return relock;
  if (!entry) {
    return [
      {
        label: '锁定文件夹…',
        title: '设置密码后，该文件夹（含子目录）的内容需要解锁才能查看',
        action: () => (taxonomy.lockDialog = { mode: 'set', dimension: 'folder', name: props.node.path }),
      },
    ];
  }
  return [
    ...relock,
    {
      label: '修改锁密码…',
      action: () => (taxonomy.lockDialog = { mode: 'change', dimension: 'folder', name: entry }),
    },
    {
      label: '移除锁…',
      title: `移除文件夹「${entry}」的锁，其他锁仍生效`,
      action: () => (taxonomy.lockDialog = { mode: 'remove', dimension: 'folder', name: entry }),
    },
  ];
}

// ---- 侧栏筛选（底栏筛选框输入的关键词，调用方已转小写）：----
// 匹配节点与其祖先可见（祖先仅作上下文）；含匹配后代的节点强制展开，保证匹配链可达
function subtreeMatches(node: FolderNode): boolean {
  const kw = props.filter ?? '';
  return (
    node.name.toLowerCase().includes(kw) ||
    ((!taxonomy.isLocked('folder', node.path) || taxonomy.isUnlocked('folder', node.path)) && node.children.some(subtreeMatches))
  );
}

const visible = computed(() => !props.filter || subtreeMatches(props.node));
const forcedExpand = computed(() => canExpand.value && !!props.filter && props.node.children.some(subtreeMatches));
/** 展开箭头：筛选态下只有含匹配后代时才出现（否则点开是空链） */
const hasVisibleChildren = computed(() => canExpand.value && (props.filter ? props.node.children.some(subtreeMatches) : props.node.children.length > 0));

function isActive() {
  return store.view.kind === 'folder' && store.view.path === props.node.path;
}

function startEdit(kind: 'rename' | 'create') {
  editText.value = kind === 'rename' ? props.node.name : '';
  editing.value = kind;
  expanded.value = true;
}

async function submitEdit() {
  // 进入即捕获类型并同步插除编辑态：await 窗口内（建目录+全库树刷新可达数百 ms）
  // 再按 Enter（按键重复）或点击他处触发的 blur 不得二次提交（否则服务端报同名已存在）
  const kind = editing.value;
  if (kind === false) {
    return;
  }
  editing.value = false;
  const text = editText.value.trim();
  if (!text) {
    return;
  }
  if (kind === 'rename') {
    await taxonomy.folderRename(props.node.path, text);
  } else {
    await taxonomy.folderCreate(props.node.path, text);
  }
}

function onContextMenu(e: MouseEvent) {
  const pin = quick.pinMenuItem('folder', props.node.path);
  // 快速访问是本机偏好，只读客户端也可以使用。
  if (store.viewerMode) {
    menu.open([pin], e);
    return;
  }
  // 继承父锁的子目录也不能通过「在资源管理器中打开」直接查看。
  if (locked.value && !unlocked.value) {
    menu.open([{ label: '解锁…', action: onClick }, pin, ...lockMenuItems()], e);
    return;
  }
  // 远端 importer：只留新建子文件夹（folder/create 属于 Import）；
  // 重命名/删除/隐藏/重扫/刷新缓存/锁都是编辑类写，远程一律 403
  if (store.limitedWrite) {
    menu.open([pin, { label: '新建子文件夹', action: () => startEdit('create') }], e);
    return;
  }
  menu.open(
    [
      pin,
      { label: '新建子文件夹', action: () => startEdit('create') },
      { label: '重命名', action: () => startEdit('rename') },
      // 「在文件管理器中打开」依赖 Electron 主进程，浏览器（局域网查看）不出现
      ...(hasShell && !isLan.value ? [{ label: `在${fileManagerName}中打开`, action: () => void shell.openFolder(props.node.path) }] : []),
      { separator: true, label: '' },
      {
        label: hidden.value ? '恢复在全局列表显示' : '不在全局列表显示',
        title: '隐藏后其中（含子目录）素材不再出现在全部素材/根目录/未分类/未标签列表，进入该文件夹仍可见',
        action: () => void taxonomy.setHidden('folder', props.node.path, !hidden.value),
      },
      {
        label: '重新扫描',
        title: '重新遍历该文件夹（含子目录）的文件，拾取监听漏掉的新增/删除（不重建已有缓存）',
        action: () => void rescanFiles(props.node.path, props.node.name),
      },
      {
        label: '刷新缓存',
        title: '修复该文件夹（含子目录）缺失的宽高/缩略图/调色板，并清除源文件已删除的残留条目',
        action: () => void refreshCache('folder', props.node.path, props.node.name),
      },
      { separator: true, label: '' },
      ...lockMenuItems(),
      { separator: true, label: '' },
      {
        label: '删除（移入回收站）',
        danger: true,
        action: () => (deleteOpen.value = true),
      },
    ],
    e,
  );
}

/** 删除文件夹（确认框确认后执行）：其中素材按位置移入回收站 */
function confirmDelete() {
  deleteOpen.value = false;
  void taxonomy.folderDelete(props.node.path);
}

// ---- 素材/外部文件拖入（网格 → 文件夹；Finder → 文件夹）：enter/leave 成对计数防子元素间闪烁 ----
const dropDepth = ref(0);

function onDragEnter(e: DragEvent) {
  if ((!store.editLocked && isItemsDrag(e)) || (!store.viewerMode && isFilesDrag(e))) {
    dropDepth.value++;
  }
}

function onDragLeave() {
  dropDepth.value = Math.max(0, dropDepth.value - 1);
}

function onDragOver(e: DragEvent) {
  // 库内素材拖入不受影响；外部文件拖入在只读查看下拒绝放置（不 preventDefault，drop 不触发）
  if (!store.editLocked && itemsDragOver(e)) return;
  if (!store.viewerMode) {
    filesDragOver(e);
  }
}

function onDrop(e: DragEvent) {
  dropDepth.value = 0;
  if (readItemsDrop(e)) {
    if (!store.editLocked) moveSelectedToFolder(props.node.path);
    return;
  }
  // 外部文件/文件夹：结构化导入到本节点（拖入目录在本节点下重建目录树），阻断 document 级平铺导入。
  // entries 不可用的拖拽源退回 dataTransfer.files（无目录信息，文件直落本节点）
  if (store.viewerMode) return;
  const entries = droppedEntries(e);
  const files = e.dataTransfer?.files ? [...e.dataTransfer.files] : [];
  if (entries.length > 0 || files.length > 0) {
    e.stopPropagation();
    void importer.importEntries(entries, props.node.path, files);
  }
}
</script>

<template>
  <div v-if="visible">
    <div
      class="node"
      role="button"
      tabindex="0"
      :title="node.path"
      @keydown.enter.self.prevent="onClick"
      @keydown.space.self.prevent="onClick"
      :class="{ active: isActive(), 'drop-target': dropDepth > 0 }"
      :style="{ paddingLeft: 6 + depth * 14 + 'px' }"
      @click="onClick"
      @contextmenu.prevent.stop="onContextMenu"
      @dragenter="onDragEnter"
      @dragleave="onDragLeave"
      @dragover="onDragOver"
      @drop="onDrop"
    >
      <span v-if="hasVisibleChildren" class="arrow" :class="{ expanded: expanded || forcedExpand }" @click.stop="expanded = !expanded">
        <Icon name="chevronRight" :size="12" />
      </span>
      <span v-else class="arrow-placeholder" />
      <template v-if="editing !== 'rename'">
        <Icon name="folder" :size="14" />
        <span class="name">{{ node.name }}</span>
        <Icon v-if="locked && !unlocked" name="lock" :size="12" class="node-hidden" />
        <Icon v-else-if="locked" name="unlock" :size="12" class="node-hidden" />
        <Icon v-if="hidden" name="eyeOff" :size="12" class="node-hidden" />
      </template>
      <input v-else v-model="editText" v-focus class="edit" @keydown.enter="submitEdit" @keydown.esc="editing = false" @blur="submitEdit" @click.stop />
      <span v-if="editing !== 'rename' && (!locked || unlocked)" class="count">{{ node.count || '' }}</span>
    </div>

    <div v-if="editing === 'create'" class="node" :style="{ paddingLeft: 12 + (depth + 1) * 14 + 'px' }">
      <span class="arrow-placeholder" />
      <input v-model="editText" v-focus class="edit" placeholder="新文件夹名称" @keydown.enter="submitEdit" @keydown.esc="editing = false" @blur="submitEdit" />
    </div>

    <template v-if="canExpand && (expanded || forcedExpand)">
      <FolderTreeNode v-for="child in node.children" :key="child.path" :node="child" :depth="depth + 1" :filter="filter" />
    </template>

    <ConfirmDialog
      v-if="deleteOpen"
      :title="`删除文件夹「${node.name}」？`"
      description="其中素材将一并移入回收站，之后仍可从回收站恢复。"
      confirm-text="移入回收站"
      danger
      @confirm="confirmDelete"
      @cancel="deleteOpen = false"
    />
  </div>
</template>

<style scoped>
.node {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 8px 5px 0;
  border-radius: 5px;
  margin-left: 6px;
  cursor: pointer;
  overflow: hidden;
}

@media (hover: hover) {
  .node:hover {
    background: var(--bg-2);
  }
}

.node.active {
  /* Eagle 式选中高亮:暗灰微亮(--bg-3),不用亮色 accent */
  background: var(--bg-3);
  color: #fff;
}

/* Eagle 式:选中行的计数纯白加粗,灰字压蓝底对比度不足 */
.node.active .count {
  color: #fff;
  font-weight: 600;
}

/* 素材悬停：整行高亮示意可放置 */
.node.drop-target {
  background: color-mix(in srgb, var(--accent) 30%, transparent);
  outline: 1px dashed var(--accent);
  outline-offset: -1px;
}

/* 展开箭头用 SVG 图标（与分区标题同款）：▸ 字形在字身框内偏左，绕盒子中心旋转会把水平偏移转成
   垂直偏移（展开态上移约 4px）；图标在槽位内居中后，旋转前后可视中心不变 */
.arrow {
  flex: none;
  align-self: stretch;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  color: var(--fg-1);
  transition: transform 0.1s;
}

.arrow.expanded {
  transform: rotate(90deg);
}

.arrow-placeholder {
  flex: none;
  width: 14px;
}

.name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.count {
  padding-right: 4px;
  font-size: 11px;
  color: var(--fg-1);
}

/* 全局列表隐藏标记（名称右侧眼睛划线图标） */
.node-hidden {
  flex: none;
  color: var(--fg-1);
}

.edit {
  flex: 1;
  min-width: 0;
  padding: 1px 6px;
}
</style>
