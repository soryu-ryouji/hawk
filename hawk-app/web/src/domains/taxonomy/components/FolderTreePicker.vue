<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { onClickOutside, useEventListener } from '@vueuse/core';
import { useTaxonomyStore } from '@/domains/taxonomy';
import Icon from '@/shared/ui/Icon.vue';
import type { FolderNode } from '@/shared/types';

// Eagle 式文件夹树选择弹出层（检查器「文件夹」使用）：点击当前值弹出，
// 点击文件夹行即选中移动（无确认，与 Eagle 一致）；点外部/Esc 关闭。
// 视口定位（含高度预估与翻转判定）由本弹层挂载时自行测量触发按钮——
// 使用方只管开/关，不感知定位细节。
// 仅编辑版使用——只读端（触屏/viewer）的文件夹是纯文字跳转。
const props = defineProps<{
  /** 当前所在文件夹（"" 为根目录），高亮并默认沿其路径展开 */
  current: string;
  /** 触发按钮（检查器的文件夹当前值按钮）：点击它属于 toggle，不得按「点外部」关闭——
   * 否则 pointerdown 先关、click 后开，再点一次永远关不上 */
  trigger: HTMLElement | null;
}>();
const emit = defineEmits<{ pick: [path: string]; close: [] }>();

const taxonomy = useTaxonomyStore();
const panelEl = ref<HTMLElement | null>(null);
onClickOutside(panelEl, () => emit('close'), { ignore: [computed(() => props.trigger)] });

// 视口锚点：挂载时测量触发按钮（null = 尚未定位，不渲染面板）。
// flip = 下方空间不足时向上弹出；高度按面板 max-height 300px + 边距预估
const anchor = ref<{ left: number; width: number; top: number; bottom: number; flip: boolean } | null>(null);

onMounted(() => {
  const rect = props.trigger?.getBoundingClientRect();
  if (!rect) {
    emit('close');
    return;
  }
  const ESTIMATED_HEIGHT = 308;
  anchor.value = {
    left: rect.left,
    width: rect.width,
    top: rect.bottom + 4,
    bottom: window.innerHeight - rect.top + 4,
    flip: rect.bottom + ESTIMATED_HEIGHT > window.innerHeight,
  };
  // 面板由 anchor 驱动 v-if，渲染后再聚焦（按键拦截依赖焦点在面板内）
  void nextTick(() => panelEl.value?.focus());
});

// 面板内按键不透传给全局快捷键（Delete/Backspace 不误删素材）；Esc 关闭
useEventListener(panelEl, 'keydown', (e: KeyboardEvent) => {
  e.stopPropagation();
  if (e.key === 'Escape') {
    emit('close');
  }
});

/** 展开态（不持久化）：默认沿当前文件夹路径展开，其余收起 */
const expanded = ref<Set<string>>(new Set());
for (let dir = props.current; dir.includes('/'); dir = dir.slice(0, dir.lastIndexOf('/'))) {
  expanded.value.add(dir);
}

function toggle(path: string) {
  if (!canExpand(path)) return;
  const next = new Set(expanded.value);
  if (next.has(path)) {
    next.delete(path);
  } else {
    next.add(path);
  }
  expanded.value = next;
}

function canExpand(path: string): boolean {
  return !taxonomy.isLocked('folder', path) || taxonomy.isUnlocked('folder', path);
}

/** 展开过滤后的可见行（平铺渲染，与 taxonomy.flatFolders 同款思路） */
const rows = computed(() => {
  const out: { path: string; name: string; depth: number; hasChildren: boolean }[] = [];
  const walk = (children: FolderNode['children'], depth: number) => {
    for (const child of children) {
      const expandable = canExpand(child.path);
      out.push({ path: child.path, name: child.name, depth, hasChildren: expandable && child.children.length > 0 });
      if (expandable && expanded.value.has(child.path)) {
        walk(child.children, depth + 1);
      }
    }
  };
  if (taxonomy.folders) {
    walk(taxonomy.folders.children, 0);
  }
  return out;
});

/** 选择即移动：点当前所在行视为取消（关闭不移动） */
function pick(path: string) {
  if (path !== props.current) {
    emit('pick', path);
  }
  emit('close');
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="anchor"
      ref="panelEl"
      class="folder-picker"
      tabindex="0"
      :style="
        anchor.flip
          ? { left: `${anchor.left}px`, width: `${anchor.width}px`, bottom: `${anchor.bottom}px` }
          : { left: `${anchor.left}px`, width: `${anchor.width}px`, top: `${anchor.top}px` }
      "
    >
      <div class="picker-title">选择所在文件夹</div>
      <div class="root-row" :class="{ active: current === '' }" @click="pick('')">（根目录）</div>
      <div
        v-for="row in rows"
        :key="row.path"
        class="node"
        :class="{ active: row.path === current }"
        :style="{ paddingLeft: 12 + row.depth * 14 + 'px' }"
        @click="pick(row.path)"
      >
        <span v-if="row.hasChildren" class="arrow" :class="{ expanded: expanded.has(row.path) }" @click.stop="toggle(row.path)">
          <Icon name="chevronRight" :size="12" />
        </span>
        <span v-else class="arrow-placeholder" />
        <span class="name">{{ row.name }}</span>
        <Icon v-if="taxonomy.isLocked('folder', row.path)" :name="canExpand(row.path) ? 'unlock' : 'lock'" :size="12" />
      </div>
      <div v-if="rows.length === 0" class="empty">暂无文件夹</div>
    </div>
  </Teleport>
</template>

<style scoped>
.folder-picker {
  position: fixed;
  z-index: 150;
  max-height: 300px;
  overflow-y: auto;
  padding: 6px 0;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-1);
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);
  outline: none;
  font-size: 12px;
}

.picker-title {
  padding: 2px 12px 6px;
  color: var(--fg-1);
  font-size: 11px;
}

.root-row,
.node {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 12px 5px 8px;
  cursor: pointer;
  white-space: nowrap;
}

@media (hover: hover) {
  .root-row:hover,
  .node:hover {
    background: var(--bg-2);
  }
}

.root-row.active,
.node.active {
  /* Eagle 式选中高亮:暗灰微亮(--bg-3),不用亮色 accent */
  background: var(--bg-3);
  color: #fff;
}

.arrow {
  display: flex;
  align-items: center;
  justify-content: center;
  align-self: stretch;
  width: 14px;
  flex: none;
  transition: transform 0.1s;
}

.arrow.expanded {
  transform: rotate(90deg);
}

.arrow-placeholder {
  width: 14px;
  flex: none;
}

.name {
  overflow: hidden;
  text-overflow: ellipsis;
}

.empty {
  padding: 8px 12px;
  color: var(--fg-1);
}
</style>
