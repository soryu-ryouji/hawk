<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { useVirtualList } from '@vueuse/core';
import { useTaxonomyStore } from '../store';
import { useQuickAccessStore } from '../quickAccess';
import Icon from '@/shared/ui/Icon.vue';

defineProps<{ title: string; count: number }>();
const emit = defineEmits<{ confirm: [path: string]; cancel: [] }>();
const taxonomy = useTaxonomyStore();
const quick = useQuickAccessStore();
const dialog = useTemplateRef('dialog');
const search = useTemplateRef('search');
const query = ref('');
const onlyLocked = ref(false);
const selected = ref<string>();
const pinned = computed(() => new Set(quick.pins.filter((p) => p.kind === 'folder').map((p) => p.name)));
const folders = computed(() => {
  const entries = taxonomy.flatFolders.map(({ path }) => {
    const slash = path.lastIndexOf('/');
    const name = path.slice(slash + 1) || '根目录';
    return {
      path,
      name,
      parent: slash < 0 ? '' : path.slice(0, slash),
      key: (path || name).toLowerCase(),
      pinned: pinned.value.has(path),
      locked: taxonomy.isLocked('folder', path),
    };
  });
  return entries.filter((f) => f.pinned).concat(entries.filter((f) => !f.pinned));
});
const results = computed(() => {
  const words = query.value.trim().toLowerCase().split(/\s+/);
  return folders.value.filter((f) => (!onlyLocked.value || f.locked) && words.every((word) => f.key.includes(word)));
});
const active = computed(() => results.value.findIndex((f) => f.path === selected.value));
const target = computed(() => results.value[active.value]);
const rowHeight = 40;
const { list, containerProps, wrapperProps, scrollTo } = useVirtualList(results, { itemHeight: rowHeight });

onMounted(() => {
  document.body.classList.add('dialog-open');
  dialog.value?.showModal();
  search.value?.focus();
});
onBeforeUnmount(() => {
  dialog.value?.close();
  document.body.classList.remove('dialog-open');
});
watch([query, onlyLocked], () => {
  selected.value = query.value.trim() || onlyLocked.value ? results.value[0]?.path : undefined;
  scrollTo(0);
});

function choose(index: number) {
  const folder = results.value[index];
  if (!folder) return;
  selected.value = folder.path;
  const el = containerProps.ref.value;
  if (el && (index * rowHeight < el.scrollTop || (index + 1) * rowHeight > el.scrollTop + el.clientHeight)) scrollTo(index, { block: 'nearest' });
  search.value?.focus();
}
function confirm() {
  if (target.value) emit('confirm', target.value.path);
}
function toggleLocked() {
  onlyLocked.value = !onlyLocked.value;
  search.value?.focus();
}
function onKey(e: KeyboardEvent) {
  if (e.isComposing || e.target !== search.value) return;
  if (e.key === 'ArrowDown') choose(Math.min(active.value + 1, results.value.length - 1));
  else if (e.key === 'ArrowUp') choose(active.value < 0 ? results.value.length - 1 : Math.max(active.value - 1, 0));
  else if (e.key === 'Enter' && !e.repeat) confirm();
  else return;
  e.preventDefault();
}
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="move-dialog"
      aria-modal="true"
      aria-labelledby="move-title"
      closedby="any"
      @cancel.prevent="emit('cancel')"
      @keydown.stop="onKey"
    >
      <header>
        <strong id="move-title">{{ title }}</strong>
        <small>已选 {{ count }} 项</small>
        <button class="close" aria-label="关闭" @click="emit('cancel')"><Icon name="close" :size="15" /></button>
      </header>
      <div class="search-row">
        <label>
          <Icon name="search" :size="15" />
          <input
            ref="search"
            v-model="query"
            placeholder="搜索文件夹名称或路径"
            aria-label="搜索目标文件夹"
            role="combobox"
            aria-expanded="true"
            aria-controls="move-options"
            :aria-activedescendant="target ? 'move-' + active : undefined"
          />
        </label>
        <button v-if="taxonomy.locks.folders.length" class="locked-filter" :aria-pressed="onlyLocked" @click="toggleLocked">
          <Icon name="lock" :size="13" />已上锁
        </button>
      </div>
      <div v-bind="containerProps" id="move-options" class="options" role="listbox" aria-label="目标文件夹">
        <div v-bind="wrapperProps">
          <div
            v-for="{ data: row, index } in list"
            :id="'move-' + index"
            :key="row.path"
            class="option"
            role="option"
            :aria-selected="index === active"
            :aria-setsize="results.length"
            :aria-posinset="index + 1"
            :title="row.path || row.name"
            :style="{ height: rowHeight + 'px' }"
            @click="choose(index)"
          >
            <Icon :name="row.path ? 'folder' : 'home'" :size="16" />
            <span class="path">
              <span class="name">{{ row.name }}</span>
              <small v-if="row.parent" class="parent">{{ row.parent }}</small>
            </span>
            <small v-if="row.pinned" class="pin">快速访问</small>
            <Icon v-if="row.locked" :name="taxonomy.isUnlocked('folder', row.path) ? 'unlock' : 'lock'" :size="14" />
            <Icon v-if="index === active" name="check" :size="15" />
          </div>
        </div>
        <p v-if="!results.length">没有匹配的文件夹</p>
      </div>
      <footer>
        <small v-if="target" class="destination" :title="target.path">
          <span v-if="target.locked && !taxonomy.isUnlocked('folder', target.path)" class="locked" role="img" aria-label="已锁定">
            <Icon name="lock" :size="13" />
          </span>
          {{ target.path || target.name }}
        </small>
        <button @click="emit('cancel')">取消</button>
        <button class="primary" :disabled="!target || !count" @click="confirm">移动</button>
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped>
.move-dialog[open] {
  width: min(490px, 94vw);
  max-height: 92dvh;
  margin: auto;
  padding: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-1);
  color: var(--fg-0);
  box-shadow: 0 20px 56px #0007;
  font-size: 13px;
}
.move-dialog::backdrop {
  background: #0007;
}
header,
footer,
.search-row,
label,
.option,
.locked-filter,
.close {
  display: flex;
  align-items: center;
  gap: 8px;
}
header {
  padding: 12px 14px 10px 18px;
}
strong {
  font-size: 14px;
}
small,
.close,
label,
.locked-filter,
p {
  color: var(--fg-1);
  font-size: 12px;
}
.close {
  margin-left: auto;
  border: none;
  padding: 5px;
  background: transparent;
}
.search-row {
  padding: 0 16px 10px;
}
label {
  flex: 1;
  min-width: 0;
  padding: 0 9px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 6px;
}
label:focus-within {
  border-color: var(--accent);
}
input {
  flex: 1;
  min-width: 0;
  color: var(--fg-0);
  font-size: 13px;
  padding: 7px 0;
  border: none;
  background: transparent;
}
.locked-filter {
  align-self: stretch;
  gap: 4px;
  padding: 0 9px;
  border-radius: 6px;
}
.locked-filter[aria-pressed='true'] {
  color: #efbd72;
  background: #efbd7212;
  border-color: #efbd7240;
}
.options {
  height: min(42dvh, 320px);
  padding: 0 8px;
  overscroll-behavior: contain;
}
.option {
  padding: 0 10px;
  gap: 10px;
  border-radius: 6px;
  cursor: pointer;
}
.option :deep(svg) {
  flex: none;
  color: var(--fg-1);
}
.name,
.parent,
.destination {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.path {
  display: flex;
  align-items: baseline;
  flex: 1;
  gap: 8px;
  min-width: 0;
}
.name {
  flex-shrink: 0;
  max-width: 100%;
}
.name:not(:last-child) {
  max-width: 65%;
}
.pin {
  white-space: nowrap;
  font-size: 11px;
}
@media (hover: hover) {
  .option:hover,
  .close:hover {
    background: var(--bg-2);
  }
}
.option[aria-selected='true'] {
  background: color-mix(in srgb, var(--accent) 18%, var(--bg-1));
}
.option[aria-selected='true'] :deep(svg) {
  color: #8eb5ff;
}
p {
  text-align: center;
  margin-top: 26px;
}
footer {
  justify-content: flex-end;
  border-top: 1px solid var(--border);
  margin-top: 8px;
  padding: 12px 16px;
  background: var(--bg-2);
}
footer small {
  margin-right: auto;
  min-width: 0;
}
.locked {
  color: #efbd72;
}
footer button {
  flex: none;
  min-width: 64px;
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--bg-3);
}
.primary {
  background: var(--accent);
  color: white;
  border: none;
}
.primary:disabled {
  opacity: 0.45;
}
@media (max-width: 420px) {
  .pin {
    display: none;
  }
  footer {
    padding: 10px;
  }
  footer small {
    font-size: 11px;
  }
}
</style>
