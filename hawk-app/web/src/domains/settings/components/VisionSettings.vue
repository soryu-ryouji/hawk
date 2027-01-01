<script setup lang="ts">
import { computed, ref, watch, onMounted, useId } from 'vue';
import type { PluginState } from '@/shared/types';
import { usePluginStore } from '@/shared/lib/plugins';
import SelectBox from '@/shared/ui/SelectBox.vue';

const props = defineProps<{ settings: NonNullable<PluginState['vision']> }>();
const store = usePluginStore();
const modelLabel = useId();
const endpoint = ref(props.settings.endpoint);
const model = ref(props.settings.model);
const key = ref('');
const clear = ref(false);
const available = ref<string[]>([]);
const notice = ref('');
const form = ref<HTMLFormElement>();
onMounted(() => form.value?.closest('article')?.scrollIntoView({ block: 'nearest' }));
const local = computed(() => {
  try {
    return ['localhost', '[::1]', '127.0.0.1'].includes(new URL(endpoint.value).hostname);
  } catch {
    return false;
  }
});
const keep = computed(() => props.settings.hasKey && props.settings.endpoint === endpoint.value.trim() && !clear.value);
const dirty = computed(() => !!key.value || clear.value || endpoint.value.trim() !== props.settings.endpoint || model.value.trim() !== props.settings.model);
const secret = () => key.value.trim() || (keep.value ? undefined : '');
watch(endpoint, () => {
  available.value = [];
  key.value = '';
  clear.value = false;
  notice.value = '';
});
async function discover() {
  notice.value = '';
  await store.change({ op: 'visionModels', endpoint: endpoint.value, key: secret() });
  if (store.error) return;
  available.value = store.snapshot.list.find((p) => p.vision)?.vision?.available ?? [];
  notice.value = available.value.length ? '找到 ' + available.value.length + ' 个模型' : '服务已连接，暂无可用模型。';
}
async function apply() {
  await store.change({ op: 'vision', settings: { endpoint: endpoint.value, model: model.value }, key: secret() });
  if (store.error) return;
  endpoint.value = props.settings.endpoint;
  model.value = props.settings.model;
  key.value = '';
  clear.value = false;
  available.value = [];
  notice.value = '已更新视觉模型';
}
</script>
<template>
  <form ref="form" class="vision" @submit.prevent="apply">
    <label>服务地址<input v-model="endpoint" type="url" required autocomplete="off" :disabled="store.busy" /></label>
    <label
      >API 密钥<input v-model="key" type="password" autocomplete="new-password" :placeholder="keep ? '已保存，留空保持不变' : '可选'" :disabled="store.busy"
    /></label>
    <label v-if="settings.hasKey && settings.endpoint === endpoint.trim() && !key" class="forget"
      ><input type="checkbox" v-model="clear" />清除已保存的密钥</label
    >
    <div class="picker" v-if="available.length">
      <span :id="modelLabel">模型 ID</span>
      <SelectBox :label-id="modelLabel" v-model="model" :options="available.map((value) => ({ value, label: value }))" :disabled="store.busy" />
      <button
        type="button"
        @click="
          available = [];
          notice = '';
        "
      >
        手动填写
      </button>
    </div>
    <label v-else>模型 ID<input v-model="model" required maxlength="160" :disabled="store.busy" /></label>
    <p v-if="!local" class="field-error">将向指定的外部服务发送缩略图，可能会产生费用。更改地址会清除原密钥。</p>
    <div class="controls">
      <button type="button" :disabled="store.busy || !endpoint.trim()" @click="discover">读取模型</button>
      <span role="status" :class="{ 'field-error': store.error }">{{ store.error || notice }}</span>
      <button class="primary" :disabled="store.busy || !dirty">应用配置</button>
    </div>
  </form>
</template>
<style scoped>
.vision {
  display: grid;
  gap: 9px;
  width: 100%;
  min-width: 0;
}
label,
.picker {
  display: grid;
  grid-template-columns: 74px minmax(0, 1fr);
  align-items: center;
}
input {
  min-width: 0;
}
input:not([type='checkbox']) {
  padding: 6px 9px;
}
.picker {
  grid-template-columns: 74px minmax(0, 1fr) auto;
}
.picker button {
  margin-left: 6px;
}

.forget,
.controls {
  display: flex;
  align-items: center;
  gap: 8px;
}
.forget {
  margin-left: 74px;
  min-width: 0;
}
.controls {
  flex-wrap: wrap;
}
.controls span {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--fg-1);
}
@media (max-width: 460px) {
  .picker,
  label {
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
  }
  .picker button,
  .forget {
    margin-left: 0;
  }
}
</style>
