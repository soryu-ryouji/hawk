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
  const ai = computed(() => snapshot.value.list.find((p) => p.id === 'ai'));
  async function refresh() {
    if (!hasShell || busy.value) return;
    const request = ++version;
    try {
      const data = await shell.plugins();
      if (request === version) snapshot.value = data;
    } catch (e) {
      if (request === version) error.value = errorText(e);
    }
  }
  async function change(change: PluginChange) {
    if (busy.value) return;
    ++version;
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
  return { snapshot, busy, error, ai, refresh, change };
});
