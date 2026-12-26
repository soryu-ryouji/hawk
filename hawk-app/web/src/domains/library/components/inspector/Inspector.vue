<script setup lang="ts">
// 检查器壳：顶部拖拽条+ 按选中数分区分发：
// 单选 → InspectorItem（完整编辑）；多选 → InspectorBatch（批量操作）；无选中 → InspectorViewSummary（分区状态）。
// 壳只做分发，三种形态的实现在各自组件内。
import { useLibraryStore } from '../../store';
import { shell } from '@/shared/lib/platform';
import InspectorItem from './InspectorItem.vue';
import InspectorBatch from './InspectorBatch.vue';
import InspectorViewSummary from './InspectorViewSummary.vue';

const store = useLibraryStore();

/** 顶部拖拽条双击切换最大化（与 TitleBar 一致；条内无交互控件，无需排除判断） */
function onHeadDblClick() {
  void shell.toggleMaximizeWindow();
}
</script>

<template>
  <aside class="inspector inspector-scope" :aria-label="store.selection.length > 1 ? '批量操作' : store.selection.length ? '素材信息' : '视图概览'">
    <div class="inspector-head" @dblclick="onHeadDblClick" />
    <div class="inspector-body">
      <!-- 单选：完整编辑 -->
      <InspectorItem v-if="store.primarySelected && store.selection.length === 1" />

      <!-- 多选：批量操作 -->
      <InspectorBatch v-else-if="store.selection.length > 1" />

      <div v-else-if="store.selection.length" class="pending" role="status">{{ store.windowLoading ? '正在读取素材信息…' : '暂时无法读取素材信息' }}</div>
      <!-- 无选中：当前视图概览（参考 Eagle：分区名 + 基本信息） -->
      <InspectorViewSummary v-else />
    </div>
    <slot />
  </aside>
</template>

<style src="./inspector-shared.css"></style>

<style scoped>
.inspector {
  display: flex;
  flex-direction: column;
  background: var(--bg-1);
  border-left: 1px solid var(--border);
  overflow: hidden;
}

.inspector-head {
  flex: none;
  height: var(--chrome-height);
  -webkit-app-region: drag;
}

.pending {
  color: var(--fg-1);
}
.inspector-body {
  flex: 1;
  padding: 8px 8px 18px;
  overflow-y: auto;
  /* 两侧各保留一份滚动条宽度，切换选中态时预览与字段始终居中。 */
  scrollbar-gutter: stable both-edges;
}
</style>
