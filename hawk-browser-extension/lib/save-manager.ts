import { browser } from 'wxt/browser';
import { currentTarget } from './api';
import { itemCache, pendingJobs, removeJob, storeJob, type DownloadJob } from './download-store';
import type { MediaGroup, MediaSource } from './media';
import { notify } from './notify';
import { MissingXVideo } from './x-video';
import { failureMessage, runDownload } from './run-download';
import { PAGE_PROGRESS, POPUP_PROGRESS, type SaveProgress, type SaveStep } from './save-progress';

export type SaveOptions = {
  folderPath?: string;
  targetId?: string;
  batchItem?: number;
  group?: MediaGroup;
};

type Result = { error?: string; cancelled?: boolean };
type Port = Browser.runtime.Port;

interface Task {
  job: DownloadJob;
  controller?: AbortController;
  progress?: SaveProgress;
  retryAt?: number;
  page?: Port;
  batchItem?: number;
  resolve?: (result: Result) => void;
}

function send(port: Port, task: SaveProgress) {
  // 关闭网页或弹窗可能先于断开事件，不能因此中止保存。
  try { port.postMessage(task); } catch { /* 视图已关闭 */ }
}

function connectPage({ tab, documentId, frameId }: Browser.runtime.MessageSender) {
  if (tab?.id === undefined) return;
  try {
    return browser.tabs.connect(tab.id, { name: PAGE_PROGRESS, ...(documentId ? { documentId } : { frameId: frameId ?? 0 }) });
  } catch { /* 浏览器菜单可能来自不允许注入内容脚本的页面 */ }
}

export function installDownloads(prepare: (url: string) => Promise<void>, recordUsage: (id: string, path: string) => Promise<void>) {
  const tasks = new Map<string, Task>();
  const popups = new Set<Port>();

  function report(task: Task, step: SaveStep, canRetry?: boolean) {
    const { job } = task;
    const item = job.items[job.index]!;
    const source = URL.parse(item.pageUrl);
    const progress: SaveProgress = {
      id: job.id, kind: item.kind, index: job.index + 1, count: job.items.length,
      destination: job.destination, batchItem: task.batchItem, canRetry,
      sourceLabel: source ? source.hostname + source.pathname : undefined,
      ...step,
    };
    task.progress = progress;
    task.retryAt = step.stage === 'retrying' ? Date.now() + step.delayMs : undefined;
    if (task.page) send(task.page, progress);
    for (const popup of popups) send(popup, progress);
  }

  async function showPaused(task: Task) {
    const { checkpoint } = await itemCache(task.job.id, task.job.index);
    report(task, { stage: 'paused', loaded: checkpoint?.loaded ?? 0, total: checkpoint?.total });
  }

  function finish(task: Task, result: Result, canRetry = true) {
    const { job } = task;
    if (!result.error || !canRetry) tasks.delete(job.id);
    if (result.cancelled) {
      report(task, { stage: 'cancelled' });
    } else {
      const saved = job.saved.length;
      report(task, result.error ? { stage: 'error', saved, error: result.error } : { stage: 'done', saved }, canRetry);
      if (saved && job.folderPath) void recordUsage(job.targetId, job.folderPath).catch(() => {});
      if (task.batchItem === undefined) {
        const summary = job.group ? `整组已保存 ${saved} / ${job.items.length} 项到 ${job.destination}` : '已保存到 ' + job.destination;
        const message = result.error ? (job.group ? summary + ' · ' : '保存失败：') + result.error : summary;
        void notify(message).catch(() => {});
      }
    }
    task.page?.disconnect();
    task.page = undefined;
    task.batchItem = undefined;
    task.resolve?.(result);
    task.resolve = undefined;
  }

  async function fail(task: Task, error: unknown) {
    const message = failureMessage(error);
    // blob 地址只属于原网页，重放该任务无法获得播放器后来提供的 MP4。
    task.job.error = message;
    task.job.state = 'failed';
    try {
      if (error instanceof MissingXVideo && !task.job.group) {
        await removeJob(task.job.id);
        finish(task, { error: message }, false);
        return;
      }
      await storeJob(task.job);
    } catch (storageError) {
      finish(task, { error: failureMessage(storageError) });
      return;
    }
    finish(task, { error: message });
  }

  async function run(task: Task, action: 'start' | 'restore' | 'resume' | 'retry' | 'cancel') {
    if (task.controller) return;
    const { job } = task;
    task.controller = new AbortController();
    const { signal } = task.controller;
    const keepAlive = import.meta.env.MANIFEST_VERSION === 3
      ? setInterval(() => void browser.runtime.getPlatformInfo(), 25_000) : undefined;
    try {
      if (action !== 'cancel') {
        if (action === 'retry') {
          job.index = 0;
          job.error = undefined;
        }
        job.state = 'running';
        report(task, { stage: 'prepare' });
        await storeJob(job);
        try {
          await runDownload(job, signal, (step) => report(task, step), prepare, action !== 'start');
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        if (signal.reason === 'pause') {
          job.state = 'paused';
          await storeJob(job);
          await showPaused(task);
          return;
        }
      }
      await removeJob(job.id);
      finish(task, action === 'cancel' || signal.reason === 'cancel' ? { cancelled: true } : {});
    } catch (error) {
      await fail(task, error);
    } finally {
      clearInterval(keepAlive);
      task.controller = undefined;
    }
  }

  function control({ id, action }: { id: string; action: string }) {
    const task = tasks.get(id);
    if (!task || task.job.state === 'saving') return;
    if (task.controller) {
      if (action === 'pause' || action === 'cancel') task.controller.abort(action);
    } else if (action === 'cancel' || (action === 'resume' && task.job.state === 'paused') ||
        (action === 'retry' && task.job.state === 'failed')) {
      void run(task, action);
    }
  }

  // 每次后台启动只恢复一次。暂停的任务等待用户继续，未确认的写入不能盲目重放。
  async function restore() {
    for (const job of await pendingJobs()) {
      const task: Task = { job };
      tasks.set(job.id, task);
      if (job.state === 'paused') await showPaused(task);
      else if (job.state === 'failed') report(task, { stage: 'error', saved: job.saved.length, error: job.error });
      else if (job.state === 'saving') await fail(task, new Error('上次入库未收到确认，请检查素材库后再重试'));
      else void run(task, 'restore');
    }
  }

  const ready = restore();
  browser.runtime.onStartup.addListener(() => ready);
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== POPUP_PROGRESS) return;
    popups.add(port);
    port.onDisconnect.addListener(() => popups.delete(port));
    port.onMessage.addListener(control);
    for (const { progress, retryAt } of tasks.values()) {
      if (progress?.stage === 'retrying' && retryAt) send(port, { ...progress, delayMs: Math.max(0, retryAt - Date.now()) });
      else if (progress) send(port, progress);
    }
  });

  return async function saveMedia(source: MediaSource, options: SaveOptions, sender: Browser.runtime.MessageSender): Promise<Result> {
    const { folderPath, targetId, batchItem, group } = options;
    try {
      await ready;
      const target = await currentTarget(targetId);
      const job: DownloadJob = {
        id: crypto.randomUUID(), targetId: target.target_id, folderPath,
        destination: target.label + (folderPath ? ' / ' + folderPath : ''),
        items: group?.site === 'x' ? group.items : [source],
        group: !!group, expandPixiv: group?.site === 'pixiv',
        index: 0, saved: [], state: 'running',
      };
      const task: Task = { job, batchItem, page: connectPage(sender) };
      task.page?.onDisconnect.addListener(() => {
        void browser.runtime.lastError;
        task.page = undefined;
      });
      tasks.set(job.id, task);
      return new Promise((resolve) => {
        task.resolve = resolve;
        void run(task, 'start');
      });
    } catch (error) {
      const message = failureMessage(error);
      if (batchItem === undefined) void notify('保存失败：' + message).catch(() => {});
      return { error: message };
    }
  };
}
