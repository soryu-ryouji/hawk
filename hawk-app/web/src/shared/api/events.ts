// SSE 订阅：EventSource 断线自动重连；重连成功后回调 onReconnect 做全量对齐。
import { watch } from 'vue';
import { clearMetadataCache, setLockFree } from './metadata-cache';
import { apiConfig, unlockQueryValue } from './client';
import type { components } from './schema';
import type { GlobalFilter, Item, LibraryInfo, Locks } from '@/shared/types';

/** 后台任务进度快照（契约见 openapi.json 的 SseEvents/TaskProgress） */
export type TaskProgress = components['schemas']['TaskProgress'];

export interface EventHandlers {
  onAdded(item: Item): void;
  /** 批量入库（扫描导入合并事件，300ms 窗口）；负载为 id 列表，客户端按「有新增」信号重载骨架 */
  onItemsAdded(ids: string[]): void;
  onUpdated(item: Item): void;
  /** 完整更新不能向本连接公开时的安全降级：只含 id，重查列表并使详情缓存失效 */
  onInvalidated(ids: string[]): void;
  /** item.updated 的批量变体（调色板批量回写等）；负载为 Item 数组，就地替换缓存 */
  onItemsUpdated(items: Item[]): void;
  onTrashed(id: string): void;
  onRestored(item: Item): void;
  onRemoved(id: string): void;
  onTaskProgress(progress: TaskProgress): void;
  /** 目录结构变化:本端文件夹操作、外部进程改动、对账扫描兜底;reason 恒为 external,忽略取值 */
  onFolderChanged(reason: string): void;
  /** 改库显示名广播（本端或其他客户端发起）：负载为完整 LibraryInfo（含新显示名） */
  onLibraryUpdated(info: LibraryInfo): void;
  /** 全局列表隐藏集变更（含级联跟随与外部同步重载）：负载为完整快照，就地替换即可 */
  onGlobalFilterChanged(filter: GlobalFilter): void;
  /** 锁集变更（设锁/解除/改密、级联跟随、外部同步重载）：负载为名称快照 */
  onLocksChanged(locks: Locks): void;
  /** 局域网访问密钥创建/删除：本机设置页刷新缓存 */
  onLanAccessChanged(): void;
  /** 每次连接建立（含首次、断线与票据重连）后对齐当前任务快照 */
  onOpen(): void;
  onReconnect(): void;
}

export function connectEvents(handlers: EventHandlers): () => void {
  const { api } = apiConfig();
  let source: EventSource | null = null;
  let hadError = false;
  // 缩略图生成器会逐张推送更新。用固定时间窗合并，连续导入也能定期显示。
  let updates: Item[] = [];
  let updateTimer: ReturnType<typeof setTimeout> | undefined;

  function flushUpdates() {
    if (!updates.length) return;
    clearTimeout(updateTimer);
    const batch = updates;
    updates = [];
    if (batch.length === 1) handlers.onUpdated(batch[0]);
    else handlers.onItemsUpdated(batch);
  }

  function disconnect() {
    source?.close();
    source = null;
    clearTimeout(updateTimer);
    updates = [];
  }

  const connect = () => {
    const unlock = unlockQueryValue();
    const connection = new EventSource(`${api}/api/v1/events${unlock ? `?unlock=${encodeURIComponent(unlock)}` : ''}`);
    source = connection;
    connection.onopen = () => {
      if (connection !== source) return;
      handlers.onOpen();
      if (hadError) {
        handlers.onReconnect();
      }
      hadError = false;
    };
    connection.onerror = () => {
      if (connection === source) {
        hadError = true;
        setLockFree(false);
      }
    };

    const listen = <T>(type: string, fn: (data: T) => void) =>
      connection.addEventListener(type, (e) => {
        if (connection !== source) return;
        if (type === 'locks.changed' || type === 'lan.access.changed') setLockFree(false);
        else if (type !== 'task.progress') void clearMetadataCache();
        // 保留更新与删除、失效、锁定等事件的顺序。进度帧不打断同批更新。
        if (type !== 'item.updated' && type !== 'task.progress') flushUpdates();
        fn(JSON.parse((e as MessageEvent).data as string) as T);
      });

    listen<Item>('item.added', handlers.onAdded);
    listen<{ ids: string[] }>('items.added', (d) => handlers.onItemsAdded(d.ids));
    listen<Item>('item.updated', (item) => {
      updates.push(item);
      if (updates.length === 1) updateTimer = setTimeout(flushUpdates, 16);
      if (updates.length >= 1000) flushUpdates(); // 后台标签页的计时器可能被浏览器限频。
    });
    listen<{ id: string }>('item.invalidated', (d) => handlers.onInvalidated([d.id]));
    listen<components['schemas']['ItemsUpdatedPayload']>('items.updated', (d) => {
      if (d.items.length) handlers.onItemsUpdated(d.items);
      if (d.invalidated_ids?.length) handlers.onInvalidated(d.invalidated_ids);
    });
    listen<{ id: string }>('item.trashed', (d) => handlers.onTrashed(d.id));
    listen<Item>('item.restored', handlers.onRestored);
    listen<{ id: string }>('item.removed', (d) => handlers.onRemoved(d.id));
    listen<TaskProgress>('task.progress', handlers.onTaskProgress);
    listen<{ reason: string }>('folder.changed', (d) => handlers.onFolderChanged(d.reason));
    listen<LibraryInfo>('library.updated', handlers.onLibraryUpdated);
    listen<GlobalFilter>('global_filter.changed', handlers.onGlobalFilterChanged);
    listen<Locks>('locks.changed', handlers.onLocksChanged);
    listen<{ changed: boolean }>('lan.access.changed', () => handlers.onLanAccessChanged());
  };

  connect();
  // 解锁票据决定 SSE 可见范围；票据变化后必须重连，不能继续沿用旧权限过滤。
  const stopWatch = watch(unlockQueryValue, () => {
    disconnect();
    connect();
  });
  return () => {
    stopWatch();
    disconnect();
  };
}
