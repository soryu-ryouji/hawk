<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useIntervalFn } from '@vueuse/core';
import { usePluginCenter, type PluginEntry } from '../pluginCenter';
import { errorText } from '@/shared/lib/storeUtil';
import Icon from '@/shared/ui/Icon.vue';
import type { PluginState } from '@/shared/types';

import { shell } from '@/shared/lib/platform';
import { useLibraryStore } from '@/domains/library';
const library = useLibraryStore();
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
function subtitle(p: PluginState) {
  if (p.id === 'ai') return '语义搜索与以图搜图 · 首次下载约 412 MB';
  if (p.id === 'mcp') return '向本机 AI 客户端开放检索与整理工具';
  if (p.id === 'web') return !lan.keys.length ? '开启后自动创建连接密钥' : '浏览器可凭连接密钥访问';
  if (p.id === 'peer') return '已停止对外直连和设备发现';
  return '已停用';
}
async function toggle(p: PluginEntry) {
  error.value = '';
  plugins.error = '';
  try {
    await p.toggle();
    if ((p.id === 'ai' || p.id === 'mcp') && !p.enabled) expanded.value = p.id;
  } catch (e) {
    error.value = errorText(e);
  }
}
</script>
<template>
  <div class="pane plugin-pane">
    <header>
      <strong>插件管理</strong>
    </header>
    <p v-if="error || plugins.error || (!lan.loaded && local && lan.error)" role="alert" class="field-error">{{ error || plugins.error || lan.error }}</p>
    <section v-for="group in groups" :key="group.label" class="settings-section">
      <h3 class="settings-section-title">{{ group.label }}</h3>
      <div v-if="group.items.length" class="settings-group">
        <article v-for="p in group.items" :key="p.id" :data-plugin="p.id">
          <div class="line">
            <button class="summary" type="button" :aria-expanded="expanded === p.id" @click="expanded = expanded === p.id ? '' : p.id">
              <Icon :name="p.id === 'ai' ? 'search' : p.id === 'mcp' ? 'all' : network(p.id) ? 'globe' : 'inbox'" :size="17" />
              <span
                ><strong>{{ p.name }}</strong>
                <small v-if="p.error" role="alert" class="field-error">{{ p.error }}</small>
                <small v-else-if="p.enabled"
                  >{{ p.status || (p.ready ? '已启用' : '等待服务') }}{{ p.port ? ' · ' + (network(p.id) ? '端口 ' : '127.0.0.1:') + p.port : '' }}</small
                >
                <small v-else>{{ subtitle(p) }}</small></span
              >
              <Icon :name="expanded === p.id ? 'chevronDown' : 'chevronRight'" :size="13" />
            </button>
            <button class="switch" type="button" role="switch" :aria-label="p.name" :aria-checked="p.enabled" :disabled="p.disabled" @click="toggle(p)">
              <span class="track" />
            </button>
          </div>
          <progress v-if="p.progress !== undefined && p.progress < 1" :value="p.progress" max="1" />
          <div v-if="expanded === p.id" class="more">
            <p class="hint">{{ p.description }}</p>
            <template v-if="p.id === 'mcp' && p.enabled">
              <div class="config">
                <code>http://127.0.0.1:{{ p.port }}/mcp</code><button type="button" @click="copy">复制配置</button>
              </div>
              <p class="hint">客户端可能将素材发给其模型。关闭会撤销密钥，再次开启后请重新复制配置。</p>
            </template>
            <p v-if="p.id === 'ai'" class="hint">
              打开后在顶栏点 AI 输入描述，或把参考图拖到搜索框。也可右键素材选择「查找相似图片」。停用会停止计算并保留本机缓存。
            </p>
          </div>
        </article>
      </div>
    </section>
  </div>
</template>
<style scoped>
.plugin-pane {
  scrollbar-gutter: stable;
  gap: 16px;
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
  padding: 10px 13px;
}
article + article {
  border-top: 1px solid var(--border);
}
.summary {
  flex: 1;
  min-width: 0;
  text-align: left;
  border: none;
  background: none;
  color: var(--fg-1);
  padding: 2px;
  gap: 12px;
}
.summary:hover {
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
