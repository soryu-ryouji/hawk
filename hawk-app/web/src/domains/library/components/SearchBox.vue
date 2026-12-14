<script setup lang="ts">
import { computed, ref } from 'vue';
import { useSuggestionKeys } from '@/shared/composables/useSuggestionKeys';
import { useLibraryStore } from '../store';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { isMac } from '@/shared/lib/platform';
import Icon from '@/shared/ui/Icon.vue';
import type { ViewState } from '@/shared/types';

const emit = defineEmits<{ done: [] }>();
const store = useLibraryStore();
const taxonomy = useTaxonomyStore();
const input = ref<HTMLInputElement>();
const focused = ref(false);
const keyword = computed(() => store.searchText.trim().toLowerCase());
const applied = computed(() => store.query.keywords.join(' '));
const choices = computed(() => {
  const rows: { label: string; type: string; icon: 'folder' | 'tag' | 'category'; view: ViewState }[] = [];
  if (!focused.value || !keyword.value) return rows;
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
  return rows;
});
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
  if (option) {
    store.searchText = '';
    store.query.keywords = [];
    store.setView(option.view);
  } else {
    store.submitSearch();
  }
  input.value?.blur();
  emit('done');
}
function clear() {
  store.searchText = '';
  if (applied.value) store.submitSearch();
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
  <div class="search-box" :class="{ applied: !!applied }">
    <Icon name="search" :size="14" />
    <input
      ref="input"
      v-model="store.searchText"
      type="search"
      role="combobox"
      aria-label="搜索素材或跳转"
      :aria-expanded="focused && !!keyword"
      :aria-controls="id"
      :aria-activedescendant="focused && keyword ? id + '-' + active : undefined"
      placeholder="搜索"
      autocomplete="off"
      @focus="focused = true"
      @blur="blur"
      @input="!($event.target as HTMLInputElement).value && applied && clear()"
      @keydown="onKeydown"
    />
    <button v-if="store.searchText" class="clear" title="清空搜索" @mousedown.prevent @click="clear"><Icon name="close" :size="13" /></button>
    <kbd v-else-if="!focused">{{ isMac ? '⌘ F' : 'Ctrl F' }}</kbd>
    <div v-if="focused && keyword" :id="id" class="results" role="listbox" @mousedown.prevent>
      <button tabindex="-1" :id="id + '--1'" role="option" :aria-selected="active === -1" @click="submit(-1)">
        <Icon name="search" /><span>{{ store.searchText.trim() }}</span
        ><small>搜索当前视图</small>
      </button>
      <button
        v-for="(option, i) in choices"
        tabindex="-1"
        :id="id + '-' + i"
        :key="option.icon + option.label"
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
  gap: 6px;
  padding: 0 8px;
  width: clamp(160px, 16vw, 260px);
  min-width: 96px;
  height: 28px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-2);
  color: var(--fg-1);
}
.search-box:focus-within,
.applied {
  border-color: var(--accent);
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
kbd {
  white-space: nowrap;
  font-family: inherit;
  font-size: 11px;
  color: var(--fg-1);
}
.clear {
  border: 0;
  padding: 2px;
  line-height: 1;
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
  border: 1px solid var(--border);
  background: var(--bg-1);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgb(0 0 0 / 38%);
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
