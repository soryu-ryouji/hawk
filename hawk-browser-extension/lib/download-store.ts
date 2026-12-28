import { openDB, type DBSchema } from 'idb';
import type { MediaSource } from './media.ts';
import type { Checkpoint, DownloadCache } from './resume.ts';

// 只保存恢复所需的数据。桌面端地址、令牌和网页端口始终留在内存中。
export interface DownloadJob {
  id: string;
  targetId: string;
  destination: string;
  folderPath?: string;
  items: MediaSource[];
  group: boolean;
  expandPixiv: boolean;
  index: number;
  saved: number[];
  state: 'running' | 'paused' | 'saving' | 'failed';
  error?: string;
}

interface Downloads extends DBSchema {
  jobs: { key: string; value: DownloadJob };
  checkpoints: { key: [string, number]; value: Checkpoint };
  chunks: { key: [string, number, number]; value: Blob };
}

const database = openDB<Downloads>('hawk-downloads', 1, {
  upgrade(db) {
    db.createObjectStore('jobs', { keyPath: 'id' });
    db.createObjectStore('checkpoints');
    db.createObjectStore('chunks');
  },
});

export async function pendingJobs() {
  return (await database).getAll('jobs');
}

export async function storeJob(job: DownloadJob) {
  await (await database).put('jobs', job);
}

function chunkKeys(id: string, index: number) {
  return IDBKeyRange.bound([id, index, 0], [id, index, Infinity]);
}

export async function removeJob(id: string) {
  const tx = (await database).transaction(['jobs', 'checkpoints', 'chunks'], 'readwrite');
  const records = IDBKeyRange.bound([id, 0], [id, Infinity]);
  await Promise.all([
    tx.objectStore('jobs').delete(id),
    tx.objectStore('checkpoints').delete(records),
    tx.objectStore('chunks').delete(records),
    tx.done,
  ]);
}

// 一项收到入库确认后，在同一事务中记录成功并释放该项的文件。
export async function finishItem(job: DownloadJob) {
  const tx = (await database).transaction(['jobs', 'checkpoints', 'chunks'], 'readwrite');
  await Promise.all([
    tx.objectStore('jobs').put(job),
    tx.objectStore('checkpoints').delete([job.id, job.index]),
    tx.objectStore('chunks').delete(chunkKeys(job.id, job.index)),
    tx.done,
  ]);
}

export async function itemCache(id: string, index: number): Promise<DownloadCache> {
  const db = await database;
  const key: [string, number] = [id, index];
  const range = chunkKeys(id, index);
  const cache: DownloadCache = {
    checkpoint: await db.get('checkpoints', key),
    async reset() {
      const tx = db.transaction(['chunks', 'checkpoints'], 'readwrite');
      await Promise.all([tx.objectStore('chunks').delete(range), tx.objectStore('checkpoints').delete(key), tx.done]);
      this.checkpoint = undefined;
    },
    async append(chunk, checkpoint) {
      const offset = this.checkpoint?.loaded ?? 0;
      if (checkpoint.loaded !== offset + chunk.size) throw new Error('下载分块位置不一致');
      // 字节和断点一起提交，进程退出时只会丢掉尚未写入的尾块。
      const tx = db.transaction(['chunks', 'checkpoints'], 'readwrite');
      await Promise.all([
        tx.objectStore('chunks').add(chunk, [id, index, offset]),
        tx.objectStore('checkpoints').put(checkpoint, key),
        tx.done,
      ]);
      this.checkpoint = checkpoint;
    },
    async file() {
      if (!this.checkpoint?.complete) throw new Error('文件尚未下载完成');
      // 数据库按字节偏移排序。合并 Blob 引用，避免把整个视频复制到 JS 内存。
      const blob = new Blob(await db.getAll('chunks', range), { type: this.checkpoint.type });
      if (blob.size !== this.checkpoint.loaded) {
        await this.reset();
        throw new Error('下载缓存不完整，请重试');
      }
      return blob;
    },
  };
  return cache;
}
