<script setup lang="ts">
import { useTaxonomyStore } from '../store';
import PromptDialog from '@/shared/ui/PromptDialog.vue';

defineProps<{ title: string; excluded?: string[] }>();
const emit = defineEmits<{ confirm: [name: string]; cancel: [] }>();
const taxonomy = useTaxonomyStore();
</script>

<template>
  <PromptDialog
    :title="title"
    placeholder="选择已有分类，或输入新分类名称"
    :suggestions="taxonomy.categories.map((c) => c.name).filter((name) => !excluded?.includes(name))"
    @confirm="emit('confirm', $event)"
    @cancel="emit('cancel')"
  />
</template>
