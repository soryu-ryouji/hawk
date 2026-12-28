import type { DownloadProgress } from './download-progress.ts';
import type { MediaSource } from './media.ts';

export const PAGE_PROGRESS = 'hawk:save-progress';
export const POPUP_PROGRESS = 'hawk:active-saves';

export type SaveStep =
  | { stage: 'prepare' }
  | DownloadProgress
  | { stage: 'paused'; loaded: number; total?: number }
  | { stage: 'retrying'; attempt: number; delayMs: number; loaded: number; total?: number }
  | { stage: 'cancelled' }
  | { stage: 'save'; size: number }
  | { stage: 'done' | 'error'; saved: number; error?: string };

export type SaveProgress = SaveStep & {
  id: string;
  kind: MediaSource['kind'];
  index: number;
  count: number;
  batchItem?: number;
  destination?: string;
  sourceLabel?: string;
  canRetry?: boolean;
};

function bytes(size: number) {
  if (size < 1024) return size + ' B';
  const unit = Math.min(3, Math.floor(Math.log2(size) / 10));
  return Number((size / 1024 ** unit).toFixed(1)) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit];
}

export function describeProgress(task: SaveProgress): { title: string; detail: string; percent?: number } {
  const media = { image: '图片', 'x-video': 'X 视频', 'pixiv-video': 'Pixiv 视频', ugoira: '动图' }[task.kind];
  const label = (action: string) => action + (task.kind.endsWith('-video') ? ' ' : '') + media;
  const item = task.count > 1 ? `第 ${task.index} / ${task.count} 项` : '';
  const detail = (...values: string[]) => [item, ...values].filter(Boolean).join(' · ');
  switch (task.stage) {
    case 'prepare':
      return { title: label('准备保存'), detail: item };
    case 'paused':
    case 'retrying':
    case 'download':
    case 'convert': {
      const { loaded, total } = task;
      const known = total !== undefined && total > 0 && total >= loaded;
      const percent = known ? (loaded === total ? 100 : Math.min(99, Math.round(100 * loaded / total))) : undefined;
      if (task.stage === 'convert') {
        return { title: '正在生成 GIF', detail: detail(known ? `${loaded} / ${total} 帧` : `${loaded} 帧`), percent };
      }
      const size = known ? bytes(loaded) + ' / ' + bytes(total) : bytes(loaded);
      const transferred = known || loaded ? size : '';
      if (task.stage === 'paused') return { title: '已暂停', detail: detail(transferred), percent };
      if (task.stage === 'retrying') {
        const seconds = Math.ceil(task.delayMs / 1000);
        const title = seconds > 0 ? seconds + ' 秒后重试' : '正在重试';
        return { title, detail: detail('第 ' + task.attempt + ' 次', transferred), percent };
      }
      return { title: label('正在下载'), detail: detail(size), percent };
    }
    case 'cancelled':
      return { title: '已取消', detail: item };
    case 'save':
      return { title: '正在入库', detail: detail(bytes(task.size)) };
    case 'done':
      return { title: '已保存', detail: task.count > 1 ? task.saved + ' 项' : media };
    case 'error':
      return { title: task.saved ? `已保存 ${task.saved} / ${task.count} 项，部分失败` : '保存失败', detail: task.error ?? '' };
  }
}
