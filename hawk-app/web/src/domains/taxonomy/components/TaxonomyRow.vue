<script setup lang="ts">
import { computed, ref } from 'vue';
import { useLibraryStore, addCategoryToSelected, addTagToSelected, refreshCache } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { isItemsDrag, itemsDragOver, readItemsDrop } from '@/shared/lib/dnd';
import Icon from '@/shared/ui/Icon.vue';
import ConfirmDialog from '@/shared/ui/ConfirmDialog.vue';
import { useQuickAccessStore } from '../quickAccess';

// 侧栏分类/标签共用的行组件：两者结构完全相同（图标/名称/计数/右键菜单/拖入高亮），
// 仅 kind 相关的图标、菜单文案与 API 不同。
const props = defineProps<{
  kind: 'category' | 'tag';
  name: string;
  /** 条目计数（schema int64 为 number|string，原样透传展示） */
  count: number | string;
}>();
const emit = defineEmits<{ rename: [name: string] }>();

const store = useLibraryStore();
const taxonomy = useTaxonomyStore();
const quick = useQuickAccessStore();
const menu = useContextMenu();

const active = computed(() => store.view.kind === props.kind && store.view.name === props.name);
const kindLabel = computed(() => (props.kind === 'category' ? '分类' : '标签'));
/** 删除确认（应用内对话框，与清空回收站/重复图片等一致；不用原生 confirm） */
const deleteOpen = ref(false);

/** 全局列表隐藏标记（行尾 eyeOff 图标与右键菜单文案共用） */
const hidden = computed(() => taxonomy.isHidden(props.kind, props.name));

/** 锁（服务端强制）：被锁的分类/标签点击时要求解锁 */
const locked = computed(() => taxonomy.isLocked(props.kind, props.name));
const unlocked = computed(() => taxonomy.isUnlocked(props.kind, props.name));

function onClick() {
  // 锁定的分类/标签照常进入，内容区由 lockedView 驱动锁占位界面（不弹模态框）
  store.setView(props.kind === 'category' ? { kind: 'category', name: props.name } : { kind: 'tag', name: props.name });
}

/** 锁定菜单段（admin）：未锁→设锁；已锁→锁定回去/改密/移除 */
function lockMenuItems() {
  const relock = unlocked.value ? [{ label: '锁定回去', title: '重新隐藏本客户端的全部锁定内容（其他客户端不受影响）', action: () => taxonomy.relock() }] : [];
  if (store.role !== 'admin') return relock;
  if (!locked.value) {
    return [
      {
        label: `锁定${props.kind === 'category' ? '分类' : '标签'}…`,
        title: '设置密码后，该维度下的素材需要解锁才能查看',
        action: () => (taxonomy.lockDialog = { mode: 'set', dimension: props.kind, name: props.name }),
      },
    ];
  }
  return [
    ...relock,
    {
      label: '修改锁密码…',
      action: () => (taxonomy.lockDialog = { mode: 'change', dimension: props.kind, name: props.name }),
    },
    {
      label: '移除锁…',
      title: '只移除当前条目的锁，其他锁仍生效',
      action: () => (taxonomy.lockDialog = { mode: 'remove', dimension: props.kind, name: props.name }),
    },
  ];
}

/** 快速访问是本机偏好，只读客户端也可以使用。 */
function onContextMenu(e: MouseEvent) {
  const pin = quick.pinMenuItem(props.kind, props.name);
  if (store.editLocked) {
    menu.open([pin], e);
    return;
  }
  if (locked.value && !unlocked.value) {
    menu.open([{ label: '解锁…', action: onClick }, pin, ...lockMenuItems()], e);
    return;
  }
  menu.open(
    [
      pin,
      { label: '重命名', action: () => emit('rename', props.name) },
      {
        label: hidden.value ? '恢复在全局列表显示' : '不在全局列表显示',
        title: '隐藏后其下素材不再出现在全部素材/根目录/未分类/未标签列表，进入该维度视图仍可见',
        action: () => void taxonomy.setHidden(props.kind, props.name, !hidden.value),
      },
      {
        label: '刷新缓存',
        title: `修复该${kindLabel.value}下素材缺失的宽高/缩略图/调色板，并清除源文件已删除的残留条目`,
        action: () => void refreshCache(props.kind, props.name),
      },
      { separator: true, label: '' },
      ...lockMenuItems(),
      { separator: true, label: '' },
      {
        label: `删除${kindLabel.value}`,
        danger: true,
        action: () => (deleteOpen.value = true),
      },
    ],
    e,
  );
}

/** 删除确认：清空侧栏该维度（素材本身不删除） */
function confirmDelete() {
  deleteOpen.value = false;
  void (props.kind === 'category' ? taxonomy.categoryDelete(props.name) : taxonomy.tagDelete(props.name));
}

// 同一条目可以同时出现在快速访问和原分区，拖入时只高亮命中的行。
const dropDepth = ref(0);

function onDrop(e: DragEvent) {
  dropDepth.value = 0;
  if (store.editLocked || !readItemsDrop(e)) return;
  if (props.kind === 'category') void addCategoryToSelected(props.name);
  else void addTagToSelected(props.name);
}
</script>

<template>
  <div
    class="tax-row"
    :title="name"
    tabindex="0"
    role="button"
    @keydown.enter.prevent="onClick"
    @keydown.space.prevent="onClick"
    :class="{ active, 'drop-target': dropDepth > 0 }"
    :data-name="name"
    @click="onClick"
    @contextmenu.prevent.stop="onContextMenu"
    @dragenter="!store.editLocked && isItemsDrag($event) && dropDepth++"
    @dragleave="dropDepth = Math.max(0, dropDepth - 1)"
    @dragover="!store.editLocked && itemsDragOver($event)"
    @drop="onDrop"
  >
    <Icon :name="kind === 'category' ? 'category' : 'tag'" :size="13" />
    <span class="tax-name">{{ name }}</span>
    <Icon v-if="locked && !unlocked" name="lock" :size="12" class="tax-hidden" />
    <Icon v-else-if="locked" name="unlock" :size="12" class="tax-hidden" />
    <Icon v-if="hidden" name="eyeOff" :size="12" class="tax-hidden" />
    <span v-if="!locked || unlocked" class="tax-count">{{ count }}</span>

    <ConfirmDialog
      v-if="deleteOpen"
      :title="`删除${kindLabel}「${name}」？`"
      :description="`全部素材的该${kindLabel}将被清除，素材本身不会被删除。`"
      :confirm-text="`删除${kindLabel}`"
      danger
      @confirm="confirmDelete"
      @cancel="deleteOpen = false"
    />
  </div>
</template>

<style scoped>
/* 左缩进与树节点名称列对齐（12px 内边距 + 14px 箭头占位），三个分区内容同一垂直线 */
.tax-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px 5px 20px;
  border-radius: 5px;
  margin-left: 6px;
  cursor: pointer;
  overflow: hidden;
}

@media (hover: hover) {
  .tax-row:hover {
    background: var(--bg-2);
  }
}

.tax-row.active {
  /* Eagle 式选中高亮:暗灰微亮(--bg-3),不用亮色 accent */
  background: var(--bg-3);
  color: #fff;
}

.tax-row.active .tax-count {
  color: #fff;
  font-weight: 600;
}

/* 素材悬停：整行高亮示意可放置（与 FolderTreeNode 同款） */
.tax-row.drop-target {
  background: color-mix(in srgb, var(--accent) 30%, transparent);
  outline: 1px dashed var(--accent);
  outline-offset: -1px;
}

.tax-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tax-count {
  font-size: 11px;
  color: var(--fg-1);
}

/* 全局列表隐藏标记（行尾眼睛划线图标） */
.tax-hidden {
  flex: none;
  color: var(--fg-1);
}
</style>
