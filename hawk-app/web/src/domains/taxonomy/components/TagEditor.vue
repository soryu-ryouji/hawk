<script setup lang="ts">
import { computed, ref } from 'vue';
import SuggestionInput from '@/shared/ui/SuggestionInput.vue';
import { useLibraryStore } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';

const props = defineProps<{ modelValue: string[] }>();
const emit = defineEmits<{ add: [value: string]; remove: [value: string] }>();

const store = useLibraryStore();
const taxonomy = useTaxonomyStore();

// 与分类/文件夹一致的「＋」模式：点击才展开输入框，Enter/失焦提交，Esc 取消
const editing = ref(false);
const input = ref('');
const options = computed(() => taxonomy.tagList.map((t) => t.name).filter((name) => !props.modelValue.includes(name)));

function commit() {
  const tag = input.value.trim();
  if (editing.value && tag && !props.modelValue.includes(tag)) {
    emit('add', tag);
  }
  input.value = '';
  editing.value = false;
}

function cancel() {
  input.value = '';
  editing.value = false;
}

/** 点击标签跳转对应标签视图（已在该视图时不重查） */
function jumpTo(tag: string) {
  const v = { kind: 'tag', name: tag } as const;
  if (JSON.stringify(store.view) !== JSON.stringify(v)) {
    store.setView(v);
  }
}
</script>

<template>
  <div class="tags">
    <span v-for="tag in modelValue" :key="tag" class="chip">
      <button class="jump" :title="`查看标签「${tag}」`" @click="jumpTo(tag)">{{ tag }}</button>
      <button class="remove" title="移除标签" @click="emit('remove', tag)">×</button>
    </span>
    <SuggestionInput v-if="editing" v-model="input" :options="options" placeholder="选择或输入标签" @confirm="commit" @cancel="cancel" @blur="commit" />
    <button v-else class="add" title="添加标签" @click="editing = true">＋</button>
  </div>
</template>

<style scoped>
.tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.chip {
  max-width: 100%;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px 2px 8px;
  border-radius: 10px;
  background: var(--bg-3);
  font-size: 12px;
}

.remove {
  padding: 0 4px;
  border: none;
  background: transparent;
  color: var(--fg-1);
}

@media (hover: hover) {
  .remove:hover {
    color: var(--danger);
    background: transparent;
  }
}

/* 点击标签跳转到对应标签视图（Inspector 信息导航） */
.jump {
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

@media (hover: hover) {
  .jump:hover {
    color: var(--accent);
    background: transparent;
    text-decoration: underline;
  }
}

.add {
  padding: 0 8px;
  border-radius: 10px;
  font-size: 12px;
  line-height: 1.6;
}
</style>
