import { currentTarget, TargetUnavailableError, uploadItem } from './api.ts';
import { downloadMedia } from './download.ts';
import { finishItem, itemCache, storeJob, type DownloadJob } from './download-store.ts';
import { pixivPages } from './originals.ts';
import { isRetryable, type DownloadCache } from './resume.ts';
import type { SaveStep } from './save-progress.ts';

type Report = (step: SaveStep) => void;

export function failureMessage(error: unknown) {
  if (error instanceof DOMException && error.name === 'QuotaExceededError') return '下载缓存空间不足，请清理磁盘或移除其他任务后重试';
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

// 只自动重试读取。入库请求一旦发出，连接中断时无法推断服务端是否已经写入。
async function retry<T>(read: () => Promise<T>, signal: AbortSignal, report: Report, cache?: DownloadCache): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      signal.throwIfAborted();
      if (attempt > 3 || (!isRetryable(error) && !(error instanceof TargetUnavailableError))) throw error;
      const delayMs = 1000 * 2 ** (attempt - 1);
      report({ stage: 'retrying', attempt, delayMs, loaded: cache?.checkpoint?.loaded ?? 0, total: cache?.checkpoint?.total });
      await sleep(delayMs, signal);
      report({ stage: 'prepare' });
    }
  }
}

export async function runDownload(job: DownloadJob, signal: AbortSignal, report: Report, prepare: (url: string) => Promise<void>, restoring = false) {
  // 浏览器可能在素材库之前启动。恢复前检查原库，避免在错误的目标下重新下载。
  if (restoring) await retry(() => currentTarget(job.targetId), signal, report);
  if (job.expandPixiv) {
    const source = job.items[0]!;
    const pages = await retry(() => pixivPages(source.url, source.pageUrl, signal), signal, report);
    job.items = pages.map((url) => ({ kind: 'image', url, pageUrl: source.pageUrl }));
    job.expandPixiv = false;
    await storeJob(job);
  }
  const alreadySaved = new Set(job.saved);
  for (let index = job.index; index < job.items.length; index++) {
    if (alreadySaved.has(index)) continue;
    signal.throwIfAborted();
    const item = job.items[index]!;
    if (job.index !== index) {
      job.index = index;
      await storeJob(job);
    }
    if (job.group) report({ stage: 'prepare' });
    const cache = await itemCache(job.id, index);
    try {
      await prepare(item.kind === 'ugoira' ? 'https://i.pximg.net/' : item.url);
      const file = await retry(() => downloadMedia(item, report, { cache, signal }), signal, report, cache);
      // 重新取得短期凭证，拒绝将旧任务写入新库。
      const target = await retry(() => currentTarget(job.targetId), signal, report, cache);
      signal.throwIfAborted();
      job.state = 'saving';
      report({ stage: 'save', size: file.size });
      await storeJob(job);
      await uploadItem(target, { file, website: item.pageUrl, folder_path: job.folderPath });
    } catch (error) {
      signal.throwIfAborted();
      if (!job.group) throw error;
      job.state = 'running';
      job.error = `第 ${index + 1} 项失败，${failureMessage(error)}`;
      // 保留失败项的断点。原库仍连接时，继续处理整组中的下一项。
      await currentTarget(job.targetId);
      await storeJob(job);
      continue;
    }
    job.saved.push(index);
    job.state = 'running';
    await finishItem(job);
  }
  if (job.error) throw new Error(job.error);
}
