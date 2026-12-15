<script setup lang="ts">
import { computed, ref } from 'vue';
import type { PluginState } from '@/shared/types';
import SelectBox from '@/shared/ui/SelectBox.vue';
import { usePluginStore } from '@/shared/lib/plugins';

const props = defineProps<{ plugin: PluginState }>();
const store = usePluginStore();
const input = ref<HTMLInputElement>();
const models = computed(() => props.plugin.models ?? []);
const options = computed(() => models.value.map((m) => ({ value: m.id, label: m.name + ' · ' + m.mb + ' MB' })));
async function add() {
  const file = input.value?.files?.[0];
  if (!file || !input.value) return;
  input.value.value = '';
  if (!file.name.endsWith('.hawk-model.json') || file.size > 16384) {
    store.error = '请选择不超过 16 KB 的 .hawk-model.json 文件';
    return;
  }
  try {
    await store.change({ op: 'addModel', source: await file.text() });
  } catch {
    store.error = '模型清单读取失败';
  }
}
</script>
<template>
  <div class="models">
    <div class="model-row">
      <span>搜索模型</span>
      <SelectBox
        class="picker"
        :options="options"
        :disabled="store.busy"
        :model-value="plugin.model ?? ''"
        placeholder="选择搜索模型"
        @update:model-value="store.change({ op: 'selectModel', id: $event })"
      />
    </div>
    <p class="hint">224 建库更快，384 保留更多画面细节。开启时切换会下载模型并建立独立索引，切回可复用缓存。</p>
    <div v-for="m in models.filter((m) => m.external)" :key="m.id" class="model-row">
      <span>{{ m.name }} · {{ m.repository }}</span>
      <button v-if="plugin.model !== m.id" :disabled="store.busy" @click="store.change({ op: 'removeModel', id: m.id })">移除清单</button>
      <span v-else>使用中</span>
    </div>
    <div class="model-row">
      <input hidden type="file" accept=".json" ref="input" @change="add" />
      <button :disabled="store.busy" @click="input?.click()">导入模型清单…</button>
      <span>仅导入可信来源的 SigLIP 2 ONNX 模型</span>
    </div>
  </div>
</template>
<style scoped>
.models {
  display: grid;
  width: 100%;
  gap: 10px;
}
.model-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  overflow-wrap: anywhere;
}
.model-row span {
  min-width: 0;
}
.model-row:not(:first-child) {
  color: var(--fg-2);
}
.picker {
  width: min(100%, 265px);
}
</style>
