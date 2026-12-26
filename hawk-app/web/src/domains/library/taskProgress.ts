import { computed, ref } from 'vue';
import type { components } from '@/shared/api/schema';
import { api } from '@/shared/api/endpoints';

export function createTaskProgress() {
  /** 缩略图后台积压（task.progress 事件驱动；null 表示无积压，右下角卡片隐藏） */
  const taskBacklog = ref<{ pending: number; active: number; activeResources: { id: string; name: string; path: string }[] } | null>(null);
  let thumbnailProgressVersion = 0;
  let indexProgressVersion = 0;
  const indexProgress = ref<components['schemas']['IndexBacklog'] | null>(null);
  /** 遍历阶段总数未知，哈希只处理新增或有变动的文件。 */
  const indexProgressText = computed(() => {
    const p = indexProgress.value;
    if (!p) return '';
    if (p.phase === 'hash' && p.total) return `更新素材索引 · ${p.processed ?? 0} / ${p.total}`;
    return p.processed ? `检查文件变动 · 已查看 ${p.processed} 个文件` : '检查文件变动…';
  });

  function clearProgress() {
    thumbnailProgressVersion++;
    indexProgressVersion++;
    taskBacklog.value = null;
    indexProgress.value = null;
  }

  /** 锁权限收紧时立即撤掉资源名；下一帧 task.progress 按新权限重新填充。 */
  function clearTaskResources() {
    thumbnailProgressVersion++;
    if (taskBacklog.value?.activeResources.length) {
      taskBacklog.value = { ...taskBacklog.value, activeResources: [] };
    }
  }

  function removeTaskResources(ids: ReadonlySet<string>) {
    thumbnailProgressVersion++;
    if (!taskBacklog.value) return;
    const activeResources = taskBacklog.value.activeResources.filter((resource) => !ids.has(resource.id));
    if (activeResources.length !== taskBacklog.value.activeResources.length) {
      taskBacklog.value = { ...taskBacklog.value, activeResources };
    }
  }

  function setIndexProgress(p: components['schemas']['IndexBacklog']) {
    indexProgress.value = p.phase ? { pending: p.pending, active: p.active, phase: p.phase, processed: p.processed, total: p.total } : null;
  }

  function setThumbnailProgress(p: components['schemas']['TaskBacklog']) {
    taskBacklog.value = p.pending + p.active > 0 ? { pending: p.pending, active: p.active, activeResources: p.active_resources ?? [] } : null;
  }

  /** SSE 首次连接/重连后分别对齐扫描与缩略图。某一路收到新帧时，另一路仍需采纳快照。 */
  async function syncTaskStatus() {
    const version = ++thumbnailProgressVersion;
    const indexVersion = ++indexProgressVersion;
    try {
      const status = await api.appStatus();
      if (version === thumbnailProgressVersion) setThumbnailProgress(status.thumbnail);
      if (indexVersion === indexProgressVersion) setIndexProgress(status.index);
    } catch {
      if (version === thumbnailProgressVersion) taskBacklog.value = null;
      if (indexVersion === indexProgressVersion) indexProgress.value = null;
    }
  }

  function applyProgress(p: components['schemas']['TaskProgress']) {
    if (p.task === 'thumbnail') {
      thumbnailProgressVersion++;
      setThumbnailProgress(p);
    } else if (p.task === 'index') {
      indexProgressVersion++;
      setIndexProgress(p);
    }
  }

  return { bindings: { taskBacklog, indexProgress, indexProgressText, clearTaskResources, syncTaskStatus }, applyProgress, removeTaskResources, clearProgress };
}
