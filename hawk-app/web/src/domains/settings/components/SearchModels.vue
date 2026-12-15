<script setup lang="ts">
import { computed, ref } from 'vue';
import type { PluginState } from '@/shared/types';
import SelectBox from '@/shared/ui/SelectBox.vue';
import { platform } from '@/shared/lib/platform';
import { usePluginStore } from '@/shared/lib/plugins';

const props = defineProps<{ plugin: PluginState }>();
const store = usePluginStore();
const features = [
  ...(platform === 'win32' ? [{ key: 'gpu' as const, label: 'GPU 加速', hint: '使用 DirectML 加速图片分析。切换后会单独建索引，无需重新下载模型。' }] : []),
  { key: 'semantic', label: '多语言语义检索', hint: '用近义词或另一种语言查找备注、标签、分类和文件名。首次额外下载约 136 MB。' },
  { key: 'ocr', label: '识别图片文字', hint: '在本机识别中英文，适合截图、海报和文档。' },
  { key: 'regions', label: '分析局部画面', hint: '额外分析大图中的局部区域，索引会占用更多时间和空间。' },
] as const;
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
      <div class="picker">
        <SelectBox
          :options="options"
          :disabled="store.busy"
          :model-value="plugin.model ?? ''"
          placeholder="选择搜索模型"
          @update:model-value="store.change({ op: 'selectModel', id: $event })"
        />
      </div>
    </div>
    <p class="hint">输入尺寸越大，细节越丰富，建库越慢。各模型单独建库，切回时可复用索引。</p>
    <div class="model-row" v-for="feature in features" :key="feature.key">
      <div>
        {{ feature.label }}
        <p class="hint">{{ feature.hint }}</p>
      </div>
      <button
        class="switch"
        type="button"
        role="switch"
        :aria-label="feature.label"
        :aria-checked="!!plugin.analysis?.[feature.key]"
        :disabled="store.busy"
        @click="store.change({ op: 'analysis', key: feature.key, enabled: !plugin.analysis?.[feature.key] })"
      >
        <span class="track" />
      </button>
    </div>
    <div v-for="m in models.filter((m) => m.external)" :key="m.id" class="model-row">
      <span>{{ m.name }} · {{ m.repository }}</span>
      <button v-if="plugin.model !== m.id" :disabled="store.busy" @click="store.change({ op: 'removeModel', id: m.id })">移除清单</button>
      <span v-else>使用中</span>
    </div>
    <div class="model-row">
      <input hidden type="file" accept=".json" ref="input" @change="add" />
      <button :disabled="store.busy" @click="input?.click()">导入模型清单…</button>
      <small class="hint">仅导入可信来源的 SigLIP 2 ONNX 模型</small>
    </div>
  </div>
</template>
<style scoped>
.switch {
  border: none;
  padding: 0;
  background: none;
}
.switch[aria-checked='true'] .track {
  background: var(--accent);
  border-color: var(--accent);
}
.switch[aria-checked='true'] .track::after {
  transform: translateX(14px);
}
.model-row > div:not(.picker) {
  flex: 1;
  min-width: 120px;
  color: var(--fg-1);
}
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
.model-row span:not(.track) {
  min-width: 0;
}
.model-row:not(:first-child) {
  color: var(--fg-2);
}
.picker {
  width: min(100%, 268px);
}
</style>
