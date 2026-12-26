<script setup lang="ts">
import { computed } from 'vue';
import { useImporterStore } from '@/domains/import';
import Icon from '@/shared/ui/Icon.vue';
import { useLibraryStore } from '../store';

const store = useLibraryStore();
const importer = useImporterStore();
const supportsFolders = 'webkitdirectory' in HTMLInputElement.prototype;
const filtered = computed(() => store.ranked || store.query.keywords.length || store.activeFilterCount);
const scanning = computed(() => store.view.kind === 'all' && store.indexProgress);
const canImport = computed(() => !store.viewerMode && ['all', 'root', 'folder'].includes(store.view.kind));
</script>

<template>
  <div class="empty">
    <div v-if="store.loading" class="loading" role="status">加载中…</div>
    <template v-else-if="filtered">
      <Icon name="search" :size="30" />
      <span>没有符合搜索或筛选条件的素材</span>
      <button v-if="store.activeFilterCount" @click="store.resetFilters()">清除筛选</button>
    </template>
    <template v-else-if="store.isTrash">
      <Icon name="trash" :size="30" />
      <span>回收站为空</span>
    </template>
    <div v-else-if="scanning" class="loading" role="status">正在查找素材…</div>
    <template v-else-if="canImport">
      <img src="./empty-library.svg" alt="" draggable="false" />
      <h2>暂无素材</h2>
      <div class="actions">
        <button :disabled="!!importer.importProgress" @click="importer.pickFiles()"><Icon name="plus" :size="16" />导入文件</button>
        <button v-if="supportsFolders" :disabled="!!importer.importProgress" @click="importer.pickFiles(true)">
          <Icon name="folder" :size="16" />导入文件夹
        </button>
      </div>
    </template>
    <template v-else>
      <Icon name="inbox" :size="30" />
      <span>暂无素材</span>
    </template>
  </div>
</template>

<style scoped>
.empty {
  min-height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 14px;
  color: var(--fg-1);
  text-align: center;
}
img {
  width: min(320px, 95%);
  height: min(154px, 30vh);
  object-fit: contain;
}
h2 {
  color: var(--fg-0);
  font-size: 16px;
  font-weight: 600;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-bottom: 32px;
}
button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 14px;
  min-height: 33px;
  color: var(--fg-0);
  background: #ffffff0c;
  border-color: #ffffff1a;
  box-shadow: 0 1px 2px #0002;
}
button:enabled:hover {
  background: var(--selected);
}
button:enabled:active {
  background: var(--hover);
}
button:disabled {
  opacity: 0.55;
}
@media (pointer: coarse) {
  button {
    min-height: 44px;
  }
}
@media (max-height: 360px) {
  img {
    display: none;
  }
  .actions {
    margin: 0;
  }
}
@media (prefers-reduced-motion: no-preference) {
  .loading {
    animation: show 0.14s 0.14s both;
  }
  @keyframes show {
    from {
      opacity: 0;
    }
  }
}
</style>
