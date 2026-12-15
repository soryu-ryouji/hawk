import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { shell, hasShell } from './platform';
import type { PluginSnapshot, PluginChange } from '../types';
import { errorText } from './storeUtil';

export const usePluginStore = defineStore('plugins', () => {
  const snapshot = ref<PluginSnapshot>({ list: [] });
  const busy = ref(false);
  const error = ref('');
  let version = 0;
  let refreshing = false;
  let refreshError = '';
  const ai = computed(() => snapshot.value.list.find((p) => p.id === 'ai'));
  const aiAvailable = computed(() => !!ai.value?.enabled && (!ai.value.remote || ai.value.ready));
  // 插件面板和素材页会同时轮询。慢连接上等待已有请求，切库时则立即刷新。
  async function refresh(force = false) {
    if (!hasShell || busy.value || (refreshing && !force)) return;
    refreshing = true;
    const request = ++version;
    try {
      const data = await shell.plugins();
      if (request !== version) return;
      snapshot.value = data;
      if (error.value === refreshError) error.value = '';
    } catch (e) {
      if (request === version) {
        refreshError = errorText(e);
        error.value = refreshError;
      }
    } finally {
      if (request === version) refreshing = false;
    }
  }
  async function change(change: PluginChange) {
    if (busy.value) return;
    ++version;
    refreshing = false;
    refreshError = '';
    busy.value = true;
    error.value = '';
    try {
      snapshot.value = await shell.changePlugin(change);
    } catch (e) {
      error.value = errorText(e);
    } finally {
      busy.value = false;
    }
  }
  return { snapshot, busy, error, ai, aiAvailable, refresh, change };
});
