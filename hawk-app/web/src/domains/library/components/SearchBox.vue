<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useSuggestionKeys } from '@/shared/composables/useSuggestionKeys';
import { useLibraryStore } from '../store';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { usePluginStore } from '@/shared/lib/plugins';
import { readItemsDrop } from '@/shared/lib/dnd';
import { splitKey } from '../logic/viewLogic';
import { isMac } from '@/shared/lib/platform';
import Icon from '@/shared/ui/Icon.vue';
import type { ViewState } from '@/shared/types';

const emit = defineEmits<{ done: [] }>();
const store = useLibraryStore();
const taxonomy = useTaxonomyStore();
const input = ref<HTMLInputElement>();
const focused = ref(false);
const keyword = computed(() => store.searchText.trim().toLowerCase());
const applied = computed(() => store.ranked?.label ?? store.query.keywords.join(' '));
const plugins = usePluginStore();
const available = computed(() => plugins.aiAvailable && !store.isTrash);
const aiMode = ref(false);
const file = ref<HTMLInputElement>();
const drag = ref(false);
watch(available, (enabled) => {
  if (!enabled) {
    aiMode.value = false;
    if (store.isTrash && store.ranked?.source === 'ai') clear();
  }
});
watch(
  () => store.ranked,
  (v) => {
    if (v) aiMode.value = v.source === 'ai';
  },
);
function toggleMode() {
  aiMode.value = !aiMode.value;
  if (store.ranked || store.rankingBusy) clear();
  focus();
}
async function byFile(image?: File) {
  if (!image) return;
  if (!/^image\/(png|jpeg|webp|avif|gif|bmp|tiff)$/i.test(image.type) || image.size > 20 * 1024 * 1024) {
    store.showToast('请选择 20 MB 以内的图片');
    return;
  }
  try {
    await store.searchRanked({ image: new Uint8Array(await image.arrayBuffer()) }, '相似 · ' + image.name);
  } catch {
    store.showToast('无法读取参考图');
  }
}
function drop(e: DragEvent) {
  drag.value = false;
  if (!available.value) return;
  e.stopPropagation();
  e.preventDefault();
  const key = readItemsDrop(e)?.[0];
  if (key) void store.searchRanked({ id: splitKey(key).id }, '相似 · ' + splitKey(key).path.split('/').at(-1));
  else void byFile(e.dataTransfer?.files[0]);
}
function dragOver(e: DragEvent) {
  if (!available.value) return;
  drag.value = true;
  e.stopPropagation();
  e.preventDefault();
}
function choose() {
  void byFile(file.value?.files?.[0]);
  if (file.value) file.value.value = '';
}
const choices = computed(() => {
  const rows: ({ label: string; type: string } & (
    { icon: 'folder' | 'tag' | 'category'; view: ViewState } | { icon: 'search'; plugin: string; command: string }
  ))[] = [];
  if (aiMode.value || !focused.value || !keyword.value) return rows;
  for (const kind of ['folder', 'category', 'tag'] as const) {
    let count = 0;
    const options = kind === 'folder' ? taxonomy.flatFolders : kind === 'category' ? taxonomy.categories : taxonomy.tagList;
    for (const option of options) {
      const name = 'path' in option ? option.path : option.name;
      if (!name.toLowerCase().includes(keyword.value)) continue;
      rows.push({
        label: name,
        type: kind === 'folder' ? '文件夹' : kind === 'tag' ? '标签' : '分类',
        icon: kind,
        view: kind === 'folder' ? { kind, path: name } : { kind, name },
      });
      if (++count === 3) break;
    }
  }
  if (!store.editLocked && !store.isTrash) {
    for (const p of plugins.snapshot.list) {
      if (!p.enabled) continue;
      for (const c of p.commands ?? []) {
        if (c.scope === 'search') rows.push({ icon: 'search', type: p.name, label: c.title, plugin: p.id, command: c.id });
      }
    }
  }
  return rows;
});
watch(
  () => plugins.snapshot.list,
  (list) => {
    const source = store.ranked?.source;
    if (!source) return;
    const provider = list.find((p) => p.id === source);
    // 短暂失联时保留已显示的结果，只有明确停用或移除才清空。
    if (!provider?.enabled && !provider?.error) clear();
  },
);
const {
  active,
  listId: id,
  onKeydown,
} = useSuggestionKeys(choices, submit, () => {
  input.value?.blur();
  emit('done');
});
function submit(index: number) {
  const option = choices.value[index];
  if (!option && store.ranked && store.searchText === applied.value) {
    input.value?.blur();
    emit('done');
    return;
  }
  if (aiMode.value && keyword.value && available.value) {
    const text = store.searchText.trim();
    void store.searchRanked({ text }, text);
  } else if (option && 'plugin' in option) {
    const input = store.searchText.trim();
    void store.searchRanked({ plugin: option.plugin, command: option.command, input }, option.type + ' · ' + input);
  } else if (option) {
    store.searchText = '';
    if (JSON.stringify(option.view) === JSON.stringify(store.view)) {
      store.submitSearch();
    } else {
      store.query.keywords = [];
      store.setView(option.view);
    }
  } else {
    store.submitSearch();
  }
  input.value?.blur();
  emit('done');
}
function clear() {
  store.searchText = '';
  if (applied.value || store.rankingBusy) store.submitSearch();
  input.value?.focus();
}
function blur() {
  focused.value = false;
  active.value = -1;
  store.searchText = applied.value;
}
function focus() {
  input.value?.focus();
  input.value?.select();
}
defineExpose({ focus });
</script>

<template>
  <div class="search-box" :class="{ applied: !!applied, drag }" @dragover="dragOver" @dragenter="dragOver" @dragleave="drag = false" @drop="drop">
    <button
      v-if="available"
      type="button"
      class="mode"
      :aria-pressed="aiMode"
      :title="aiMode ? '切换到关键词搜索' : plugins.ai?.remote ? '在当前远程设备上进行语义搜索' : '切换到语义搜索'"
      @mousedown.prevent
      @click="toggleMode"
    >
      AI
    </button>
    <Icon v-else name="search" :size="16" />
    <input
      ref="input"
      v-model="store.searchText"
      type="search"
      role="combobox"
      aria-label="搜索素材或跳转"
      :aria-keyshortcuts="isMac ? 'Meta+F' : 'Control+F'"
      :title="isMac ? '搜索（⌘ F）' : '搜索（Ctrl F）'"
      :aria-expanded="focused && !!keyword"
      :aria-controls="id"
      :aria-activedescendant="focused && keyword ? id + '-' + active : undefined"
      :placeholder="
        drag ? (plugins.ai?.remote ? '松开发送缩略图到远程设备' : '松开查找相似图片') : store.rankingBusy ? '正在搜索…' : aiMode ? '描述要找的图片' : '搜索'
      "
      autocomplete="off"
      @focus="focused = true"
      @blur="blur"
      @input="!($event.target as HTMLInputElement).value && (applied || store.rankingBusy) && clear()"
      @keydown="onKeydown"
    />
    <span v-if="store.rankingBusy" role="status" class="busy">搜索中</span>
    <template v-else-if="available">
      <input ref="file" hidden type="file" accept="image/jpeg,image/png,image/webp,image/avif,image/gif,image/bmp,image/tiff" @change="choose" />
      <button
        type="button"
        class="camera"
        :title="plugins.ai?.remote ? '以图搜图 · 发送参考图缩略图到当前远程设备' : '以图搜图 · 选择或拖入参考图'"
        @click="file?.click()"
      >
        <Icon name="photo" :size="15" />
      </button>
    </template>
    <button v-if="store.searchText || store.rankingBusy" class="clear" title="清空搜索" @mousedown.prevent @click="clear">
      <Icon name="close" :size="13" />
    </button>
    <div v-if="focused && keyword" :id="id" class="results" role="listbox" @mousedown.prevent>
      <button tabindex="-1" :id="id + '--1'" role="option" :aria-selected="active === -1" @click="submit(-1)">
        <Icon name="search" /><span>{{ store.searchText.trim() }}</span
        ><small>{{ aiMode ? '语义搜索' : '搜索当前视图' }}</small>
      </button>
      <button
        v-for="(option, i) in choices"
        tabindex="-1"
        :id="id + '-' + i"
        :key="'plugin' in option ? option.plugin + ':' + option.command : option.icon + option.label"
        role="option"
        :aria-selected="active === i"
        @click="submit(i)"
      >
        <Icon :name="option.icon" /><span :title="option.label">{{ option.label }}</span
        ><small>{{ option.type }}</small>
      </button>
    </div>
  </div>
</template>

<style scoped>
.search-box {
  position: relative;
  display: flex;
  align-items: center;
  align-self: center;
  gap: 7px;
  padding: 0 9px;
  min-width: 96px;
  height: 32px;
  border: 1px solid #ffffff14;
  border-radius: 7px;
  background: rgb(0 0 0 / 22%);
  color: #d3d4d7;
}
.busy {
  color: var(--fg-1);
  font-size: 11px;
  white-space: nowrap;
}
.mode,
.camera {
  border: 0;
  padding: 2px 3px;
  min-width: 0;
  color: var(--fg-1);
  background: none;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.25;
}
.camera {
  display: flex;
  align-items: center;
}
.mode[aria-pressed='true'] {
  background: var(--accent);
  color: white;
  border-radius: 4px;
}
.drag {
  background: color-mix(in srgb, var(--accent) 18%, var(--bg-2));
}
.drag * {
  pointer-events: none;
}
.search-box:focus-within,
.applied {
  border-color: var(--accent);
}
.search-box:focus-within {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 13%, transparent);
}
input {
  flex: 1;
  min-width: 0;
  width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--fg-0);
}
input::-webkit-search-cancel-button {
  display: none;
}
.clear {
  border: 0;
  padding: 2px;
  line-height: 1;
  background: transparent;
}
.results {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: min(328px, 86vw);
  max-height: 65vh;
  overflow: auto;
  padding: 4px;
  z-index: 120;
  border: 1px solid var(--popup-border);
  background: var(--bg-2);
  border-radius: 9px;
  box-shadow: var(--popup-shadow);
  -webkit-app-region: no-drag;
}
.results button {
  display: flex;
  align-items: center;
  gap: 9px;
  border: none;
  background: transparent;
  width: 100%;
  padding: 8px;
  color: var(--fg-0);
  text-align: left;
}
.results button:hover {
  background: var(--bg-3);
}
.results button[aria-selected='true'] {
  background: color-mix(in srgb, var(--accent) 20%, transparent);
}
.results span {
  flex: 1;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.results small {
  color: var(--fg-1);
}
</style>
