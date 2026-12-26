import { defineStore } from 'pinia';
import { computed, shallowRef, watch } from 'vue';
import { useLibraryStore } from '@/domains/library';
import { loadJSON, saveJSON, STORAGE_KEYS } from '@/shared/lib/persist';

type Kind = 'folder' | 'category' | 'tag';
type Pin = { kind: Kind; name: string };

// 只存定位信息。名称、计数和锁状态都从当前库的侧栏数据实时读取。
function uniquePins(pins: Pin[]): Pin[] {
  return [...new Map(pins.map((pin) => [`${pin.kind}:${pin.name}`, pin])).values()];
}

export const useQuickAccessStore = defineStore('quickAccess', () => {
  const library = useLibraryStore();
  const path = computed(() => library.library?.path);
  const pins = shallowRef<Pin[]>([]);

  watch(
    path,
    (value) => {
      const saved = value ? loadJSON<Pin[]>(STORAGE_KEYS.quickAccess(value), []) : [];
      pins.value = Array.isArray(saved)
        ? uniquePins(saved.filter((pin) => typeof pin?.name === 'string' && pin.name && ['folder', 'category', 'tag'].includes(pin.kind)))
        : [];
    },
    { immediate: true, flush: 'sync' },
  );

  function save(next: Pin[]) {
    pins.value = uniquePins(next);
    if (path.value) saveJSON(STORAGE_KEYS.quickAccess(path.value), pins.value);
  }

  function pinMenuItem(kind: Kind, name: string) {
    const pinned = pins.value.find((pin) => pin.kind === kind && pin.name === name);
    return {
      label: pinned ? '从快速访问移除' : '固定到快速访问',
      action: () => save(pinned ? pins.value.filter((pin) => pin !== pinned) : [...pins.value, { kind, name }]),
    };
  }

  // 取消固定只动该项。实际删除或重命名文件夹时，其下所有固定项一起更新。
  function matches(pin: Pin, kind: Kind, name: string) {
    return pin.kind === kind && (pin.name === name || (kind === 'folder' && pin.name.startsWith(name + '/')));
  }

  function rename(kind: Kind, name: string, nextName: string) {
    save(pins.value.map((pin) => (matches(pin, kind, name) ? { kind, name: nextName + pin.name.slice(name.length) } : pin)));
  }

  function remove(kind: Kind, name: string) {
    save(pins.value.filter((pin) => !matches(pin, kind, name)));
  }

  return { pins, pinMenuItem, rename, remove };
});
