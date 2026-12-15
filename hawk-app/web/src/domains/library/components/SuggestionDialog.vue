<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, reactive } from 'vue';
import { api } from '@/shared/api/endpoints';
import { apiConfig } from '@/shared/api/client';
import { errorText } from '@/shared/lib/storeUtil';
import { shell } from '@/shared/lib/platform';
import type { MetadataSuggestion } from '@/shared/types';
import { useLibraryStore } from '../store';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { splitKey } from '../logic/viewLogic';
import { suggestionPatch } from '../logic/suggestions';

const props = defineProps<{ plugin: string; command: string; title: string; keys: string[] }>();
const emit = defineEmits<{ close: [] }>();
const store = useLibraryStore();
const taxonomy = useTaxonomyStore();
const dialog = ref<HTMLDialogElement>();
const target = apiConfig();
const fields = reactive({ description: true, tags: true, category: false, name: false });
const labels = { description: '追加描述', tags: '添加标签', category: '添加分类', name: '重命名文件' };
interface Row {
  id: string;
  path: string;
  selected: boolean;
  suggestion?: MetadataSuggestion;
  tags: string;
  error: string;
  applied: boolean;
}
const unique = new Map<string, Row>();
for (const key of props.keys) {
  const { id, path } = splitKey(key);
  if (!unique.has(id)) unique.set(id, { id, path, selected: true, tags: '', error: '', applied: false });
}
const rows = ref([...unique.values()]);
const selected = computed(() => rows.value.filter((row) => !row.applied && row.selected && row.suggestion));
const generating = ref(false);
const saving = ref(false);
const remaining = computed(() => rows.value.filter((row) => !row.suggestion));
const current = ref('');
let disposed = false;
function active() {
  if (disposed) return false;
  if (apiConfig() === target && !store.editLocked) return true;
  store.showToast('素材库或访问状态已变更，已停止整理');
  emit('close');
  return false;
}
async function generate() {
  if (generating.value || saving.value) return;
  generating.value = true;
  try {
    for (const row of remaining.value) {
      if (!active()) break;
      current.value = row.id;
      row.error = '';
      try {
        const suggestion = (await shell.runPlugin({ plugin: props.plugin, command: props.command, ids: [row.id] })) as MetadataSuggestion;
        if (!active()) break;
        row.suggestion = suggestion;
        row.tags = suggestion.tags.join('，');
      } catch (e) {
        row.error = errorText(e);
        break;
      }
    }
  } finally {
    current.value = '';
    generating.value = false;
  }
}
async function apply() {
  if (generating.value || saving.value) return;
  saving.value = true;
  let changed = 0;
  try {
    for (const row of selected.value) {
      if (!active()) break;
      row.error = '';
      try {
        const item = await api.itemDetail(row.id, row.path);
        if (!active()) break;
        if (item.path !== row.path) throw new Error('文件位置已变更，请重新选择');
        const patch = suggestionPatch(item, { ...row.suggestion!, tags: row.tags.split(/[,，\n]/) }, fields);
        if (!Object.keys(patch).length) {
          row.error = '没有新内容可应用';
          continue;
        }
        const result = await api.itemUpdate(row.id, patch, row.path);
        if (!active()) break;
        store.applyEvent('item.updated', result);
        row.applied = true;
        changed++;
      } catch (e) {
        row.error = errorText(e);
      }
    }
    if (changed && active()) {
      store.showToast('已整理 ' + changed + ' 张图片');
      if (store.selection.length > 1) store.refreshSelectionAggregate();
      taxonomy.refreshTaxonomySoon();
      if (!selected.value.length && !remaining.value.length) emit('close');
    }
  } finally {
    saving.value = false;
  }
}
onMounted(() => {
  dialog.value?.showModal();
  void generate();
});
onBeforeUnmount(() => {
  disposed = true;
  if (generating.value) shell.cancelPlugin(props.plugin);
  dialog.value?.close();
});
</script>
<template>
  <Teleport to="body">
    <dialog ref="dialog" class="suggestions" aria-labelledby="suggestion-title" @keydown.stop @cancel.prevent="!saving && emit('close')">
      <header>
        <strong id="suggestion-title">{{ title }}</strong>
        <span role="status">{{ generating ? '正在生成' : '已生成' }} {{ rows.length - remaining.length }} / {{ rows.length }}</span>
      </header>
      <div class="fields">
        <label v-for="(label, key) in labels" :key="key"><input type="checkbox" v-model="fields[key]" :disabled="saving" />{{ label }}</label>
      </div>
      <section>
        <article v-for="row in rows" :key="row.id" :class="{ done: row.applied }">
          <img :src="api.thumbnailUrl(row.id, 512)" alt="" loading="lazy" />
          <div class="content">
            <label class="path"
              ><input v-if="!row.applied" type="checkbox" v-model="row.selected" :disabled="saving || !row.suggestion" /><span :title="row.path">{{
                row.path
              }}</span
              ><small v-if="row.applied">已应用</small></label
            >
            <template v-if="row.suggestion && !row.applied">
              <textarea
                v-if="fields.description"
                v-model="row.suggestion.description"
                placeholder="添加到备注末尾"
                aria-label="描述"
                rows="3"
                :disabled="saving || !row.selected"
              />
              <input v-if="fields.tags" v-model="row.tags" placeholder="标签，用逗号分隔" aria-label="标签" :disabled="saving || !row.selected" />
              <input v-if="fields.category" v-model="row.suggestion.category" placeholder="分类" aria-label="分类" :disabled="saving || !row.selected" />
              <input
                v-if="fields.name"
                v-model="row.suggestion.name"
                placeholder="文件名，不含扩展名"
                aria-label="文件名"
                :disabled="saving || !row.selected"
              />
            </template>
            <small v-if="row.error" class="field-error" role="alert">{{ row.error }}</small>
            <small v-else-if="!row.suggestion">{{ current === row.id ? '正在分析…' : '等待处理' }}</small>
          </div>
        </article>
      </section>
      <footer>
        <small>{{ fields.name ? '将修改所选位置的文件名' : '保留原有备注、标签和分类' }}</small>
        <button type="button" @click="emit('close')" :disabled="saving">{{ generating ? '停止并关闭' : '关闭' }}</button>
        <button v-if="remaining.length && !generating" type="button" :disabled="saving" @click="generate">继续生成</button>
        <button
          class="primary"
          type="button"
          :disabled="generating || saving || !selected.length || !Object.values(fields).some(Boolean) || store.editLocked"
          @click="apply"
        >
          {{ saving ? '正在应用…' : '应用到 ' + selected.length + ' 张' }}
        </button>
      </footer>
    </dialog>
  </Teleport>
</template>
<style scoped>
.suggestions[open] {
  margin: auto;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  padding: 0;
  width: min(640px, 94vw);
  max-height: 86vh;
  color: var(--fg-1);
  background: var(--bg-2);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: 0 16px 60px #0005;
  font-size: 13px;
}
.primary:not(:disabled) {
  background: var(--accent);
  border-color: var(--accent);
  color: white;
}
.primary:not(:disabled):hover {
  filter: brightness(1.1);
}
.suggestions::backdrop {
  background: #0007;
}
header,
footer,
.fields,
label,
article {
  display: flex;
  align-items: center;
  gap: 10px;
}
header,
footer,
.fields {
  padding: 14px 18px;
  flex-wrap: wrap;
}
header {
  justify-content: space-between;
}
header strong {
  font-size: 15px;
  color: var(--fg-0);
}
header span,
small {
  color: var(--fg-2);
}
.fields {
  padding-top: 0;
  gap: 16px;
}
label {
  gap: 6px;
  cursor: pointer;
}
input[type='checkbox'] {
  accent-color: var(--accent);
}
section {
  border-block: 1px solid var(--border);
  overflow-y: auto;
  min-height: 0;
  overscroll-behavior: contain;
}
article {
  padding: 16px 18px;
  align-items: flex-start;
  gap: 16px;
}
article + article {
  border-top: 1px solid var(--border);
}
img {
  width: clamp(70px, 18vw, 140px);
  height: 132px;
  object-fit: contain;
  background: var(--bg-1);
  border-radius: 6px;
}
.done img {
  height: 40px;
}
.content {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
.path span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
textarea {
  resize: vertical;
  line-height: 1.5;
  min-height: 54px;
}
.content input:not([type='checkbox']),
textarea {
  width: 100%;
  font: inherit;
  padding: 7px 9px;
  color: var(--fg-0);
  border: 1px solid var(--border);
  background: var(--bg-1);
  border-radius: 6px;
}
footer small {
  flex: 1;
}
</style>
