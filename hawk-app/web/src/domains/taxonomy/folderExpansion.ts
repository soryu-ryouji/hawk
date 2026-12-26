import { ref, shallowReactive, watch, watchEffect } from 'vue';
import { watchIgnorable } from '@vueuse/core';
import { useLibraryStore } from '@/domains/library';
import { hasUnlockTicket } from '@/shared/api/client';
import { useConnectionLabel } from '@/shared/connection';
import { loadJSON, saveJSON, STORAGE_KEYS } from '@/shared/lib/persist';

export function* folderAncestors(path: string) {
  for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
    yield path.slice(0, slash);
  }
}

/** 目录树重建、收起父节点或重新上锁都不改变各目录的展开选择。 */
export function createFolderExpansion(isLocked: (path: string) => boolean) {
  const library = useLibraryStore();
  const { peerId } = useConnectionLabel();
  const storageKey = ref<string>();
  const expanded = shallowReactive(new Set<string>());
  const sessionOnly = new Set<string>();

  watch(
    () => library.library?.path,
    (path) => {
      // 切换连接时设备标识可能先于旧库卸载发生变化，只在打开库时取一次。
      storageKey.value = path ? STORAGE_KEYS.expandedFolders(path, peerId.value) : undefined;
      expanded.clear();
      sessionOnly.clear();
      if (!storageKey.value) return;
      const saved = loadJSON<unknown>(storageKey.value, []);
      if (Array.isArray(saved)) {
        for (const entry of saved) {
          if (typeof entry === 'string' && entry && !isLocked(entry)) expanded.add(entry);
        }
      }
    },
    { immediate: true, flush: 'sync' },
  );

  // 锁变更通知可能先于改名响应到达。旧锁消失后，也不能把旧子路径写入偏好。
  watchEffect(() => {
    if (!storageKey.value) return;
    const paths: string[] = [];
    for (const path of expanded) {
      if (isLocked(path)) sessionOnly.add(path);
      if (!sessionOnly.has(path)) paths.push(path);
    }
    saveJSON(storageKey.value, paths);
  });

  // 只有导航会展开祖先。刷新目录树时，用户可能已经主动收起了当前路径。
  const { ignoreUpdates } = watchIgnorable([() => library.currentFolderPath, () => library.sessionId], ([path, session], [, previous]) => {
    if (!path || session !== previous) return;
    for (const parent of folderAncestors(path)) {
      if (isLocked(parent) && !hasUnlockTicket()) break;
      expanded.add(parent);
    }
  });

  function remap(path: string, next?: string) {
    for (const entry of [...expanded]) {
      if (entry !== path && !entry.startsWith(path + '/')) continue;
      expanded.delete(entry);
      if (!next) continue;
      const renamed = next + entry.slice(path.length);
      if (sessionOnly.has(entry) || isLocked(entry)) sessionOnly.add(renamed);
      expanded.add(renamed);
    }
  }

  return { expanded, withoutReveal: ignoreUpdates, remap };
}
