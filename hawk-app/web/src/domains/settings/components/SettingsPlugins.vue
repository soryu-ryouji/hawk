<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useIntervalFn } from '@vueuse/core';
import { usePluginCenter, type PluginEntry } from '../pluginCenter';
import { errorText } from '@/shared/lib/storeUtil';
import Icon from '@/shared/ui/Icon.vue';
import VisionSettings from './VisionSettings.vue';
import SearchModels from './SearchModels.vue';
import type { PluginState } from '@/shared/types';

import { shell } from '@/shared/lib/platform';
import { useLibraryStore } from '@/domains/library';
import sample from '../../../../../examples/orientation.hawk.js?raw';

const library = useLibraryStore();
const input = ref<HTMLInputElement>();
const result = ref('');
const running = ref(false);
async function run(plugin: string, command: string) {
  running.value = true;
  result.value = '正在运行…';
  try {
    const value = await shell.runPlugin({ plugin, command });
    result.value = typeof value === 'string' ? value : JSON.stringify(value ?? '已完成');
  } catch (e) {
    result.value = errorText(e);
  } finally {
    running.value = false;
    void plugins.refresh();
  }
}
async function install(file?: File, source?: string) {
  if (input.value) input.value.value = '';
  if (!file && !source) return;
  if (plugins.busy) return;
  error.value = '';
  plugins.error = '';
  try {
    if (file && (!file.name.endsWith('.hawk.js') || file.size > 512 * 1024)) throw new Error('请选择不超过 512 KB 的 .hawk.js 文件');
    result.value = '';
    const before = plugins.snapshot.list;
    await plugins.change({ op: 'install', source: source ?? (await file!.text()) });
    if (!plugins.error) {
      const next = plugins.snapshot.list.find((p) => p.commands && !before.some((prev) => prev.id === p.id && prev.version === p.version));
      expanded.value = next?.id ?? '';
      library.showToast('插件已导入');
    }
  } catch (e) {
    error.value = errorText(e);
  }
}
async function copy() {
  try {
    await shell.copyMcpConfig();
    library.showToast('已复制 MCP 配置，内含密钥，请妥善保管');
  } catch (e) {
    error.value = errorText(e);
  }
}

const props = defineProps<{ active: boolean }>();
const { plugins, groups, local, lan } = usePluginCenter();
const error = ref('');
const expanded = ref('');
onMounted(() => {
  void plugins.refresh();
  if (local.value) void lan.load();
});
useIntervalFn(() => {
  if (props.active) void plugins.refresh();
}, 1500);
const network = (id: string) => id === 'web' || id === 'peer';
function hasDetails(p: PluginState) {
  return p.id === 'ai' || p.id === 'mcp' || !!p.vision || !!p.commands;
}
async function toggle(p: PluginEntry) {
  error.value = '';
  plugins.error = '';
  try {
    await p.toggle();
    if ((p.id === 'ai' || p.id === 'mcp' || p.vision) && !p.enabled) expanded.value = p.id;
  } catch (e) {
    error.value = errorText(e);
  }
}
</script>
<template>
  <div class="pane plugin-pane" @dragover.stop.prevent @drop.stop.prevent="install($event.dataTransfer?.files[0])">
    <header>
      <strong>插件管理</strong>
      <input ref="input" type="file" hidden accept=".js" @change="install(input?.files?.[0])" />
      <button type="button" :disabled="plugins.busy" @click="input?.click()">安装本地插件…</button>
    </header>
    <p v-if="error || plugins.error || (!lan.loaded && local && lan.error)" role="alert" class="field-error">{{ error || plugins.error || lan.error }}</p>
    <section v-for="group in groups" :key="group.label" class="settings-section">
      <h3 class="settings-section-title">{{ group.label }}</h3>
      <div v-if="group.items.length" class="settings-group">
        <article v-for="p in group.items" :key="p.id" :data-plugin="p.id">
          <div class="line">
            <div class="summary">
              <Icon :name="p.id === 'ai' ? 'search' : p.id === 'mcp' ? 'all' : network(p.id) ? 'globe' : p.commands ? 'tag' : 'inbox'" :size="17" />
              <span
                ><strong>{{ p.name }}</strong>
                <small v-if="p.error" role="alert" class="field-error">{{ p.error }}</small>
                <small v-else-if="p.enabled || p.remote"
                  >{{ p.status || (p.ready ? '已启用' : '等待服务') }}{{ p.port ? ' · ' + (network(p.id) ? '端口 ' : '127.0.0.1:') + p.port : '' }}</small
                >
                <small v-else>已停用</small></span
              >
              <button
                v-if="hasDetails(p)"
                type="button"
                :aria-label="p.name"
                :aria-expanded="expanded === p.id"
                @click="
                  expanded = expanded === p.id ? '' : p.id;
                  result = '';
                "
              >
                <Icon :name="expanded === p.id ? 'chevronDown' : 'chevronRight'" :size="13" />
              </button>
            </div>
            <small v-if="p.remote">由远程设备管理</small>
            <button v-else class="switch" type="button" role="switch" :aria-label="p.name" :aria-checked="p.enabled" :disabled="p.disabled" @click="toggle(p)">
              <span class="track" />
            </button>
          </div>
          <progress v-if="p.progress !== undefined && p.progress < 1" :value="p.progress" max="1" />
          <div v-if="hasDetails(p) && expanded === p.id" class="more">
            <VisionSettings v-if="p.vision" :settings="p.vision" />
            <template v-else-if="p.commands">
              <code>{{ p.id }} · v{{ p.version }}</code>
              <div class="config" v-for="cmd in p.commands" :key="cmd.id">
                <span>{{ cmd.title }}</span>
                <small v-if="cmd.scope === 'suggest'">素材右键菜单 · 预览后应用</small>
                <small v-else-if="cmd.scope === 'selection'">素材右键菜单</small>
                <small v-else-if="cmd.scope === 'search'">顶栏搜索建议</small>
                <button v-else type="button" :disabled="library.editLocked || !p.enabled || running" @click="run(p.id, cmd.id)">运行</button>
              </div>
              <output v-if="result">{{ result }}</output>
              <p class="hint">插件可读写当前库（含远程库），也可由 MCP 调用。仅启用可信插件。</p>
              <button type="button" class="remove" :disabled="plugins.busy" @click="plugins.change({ op: 'remove', id: p.id })">移除插件</button>
            </template>
            <template v-if="p.id === 'mcp'">
              <div v-if="p.enabled" class="config">
                <code>http://127.0.0.1:{{ p.port }}/mcp</code><button type="button" @click="copy">复制配置</button>
              </div>
              <p class="hint">客户端可读写当前库（含远程库），可能将素材发送给模型。<template v-if="p.enabled">停用会撤销密钥。</template></p>
            </template>
            <p v-if="p.id === 'ai' && p.remote" class="hint">搜索词、素材 ID 或参考图缩略图将发送到远程设备。</p>
            <SearchModels v-else-if="p.id === 'ai'" :plugin="p" />
          </div>
        </article>
      </div>
      <button v-else type="button" class="sample" :disabled="plugins.busy" @click="install(undefined, sample)">导入示例插件</button>
    </section>
  </div>
</template>
<style scoped>
.sample {
  align-self: flex-start;
}
output {
  max-height: 120px;
  max-width: 100%;
  overflow: auto;
  overflow-wrap: anywhere;
  user-select: text;
}
.more code {
  user-select: text;
  color: var(--fg-2);
}
.plugin-pane {
  scrollbar-gutter: stable;
  gap: 13px;
}
.config,
header,
.line,
.summary {
  display: flex;
  align-items: center;
  gap: 10px;
}
.config {
  width: 100%;
  flex-wrap: wrap;
  user-select: text;
}
.config,
header {
  justify-content: space-between;
}
header strong {
  font-size: 15px;
}
article {
  padding: 9px 13px;
}
article + article {
  border-top: 1px solid var(--border);
}
.summary {
  position: relative;
  flex: 1;
  min-width: 0;
  color: var(--fg-1);
  padding: 2px;
  gap: 12px;
}
.summary button {
  display: flex;
  border: none;
  background: none;
  padding: 0;
}
.summary button::after {
  content: '';
  position: absolute;
  inset: 0;
}
.summary:has(button):hover {
  color: var(--fg-0);
}
.summary span {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.summary strong {
  color: var(--fg-0);
  font-weight: 500;
}
small {
  display: block;
  font-size: 11px;
  margin-top: 3px;
}
.more {
  display: grid;
  justify-items: start;
  gap: 9px;
  padding: 5px 0 5px 31px;
  font-size: 12px;
}
.switch {
  border: 0;
  padding: 0;
  background: none;
}
.switch[aria-checked='true'] .track {
  background: var(--accent);
  border-color: var(--accent);
}
.switch[aria-checked='true'] .track::after {
  transform: translateX(14px);
  background: white;
}
progress {
  width: calc(100% - 32px);
  height: 5px;
  margin-left: 32px;
  accent-color: var(--accent);
}
.settings-group {
  flex: none;
}
.settings-section {
  flex: none;
}
</style>
