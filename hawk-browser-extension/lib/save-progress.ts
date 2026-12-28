import type { DownloadProgress } from './download-progress.ts';
import type { MediaSource } from './media.ts';

export const PAGE_PROGRESS = 'hawk:save-progress';
export const POPUP_PROGRESS = 'hawk:active-saves';

export type SaveStep =
  | { stage: 'prepare' }
  | DownloadProgress
  | { stage: 'save'; size: number }
  | { stage: 'done' | 'error'; saved: number; error?: string };

export type SaveProgress = SaveStep & {
  id: string;
  kind: MediaSource['kind'];
  index: number;
  count: number;
  batchItem?: number;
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
  const detail = (value: string) => [item, value].filter(Boolean).join(' · ');
  switch (task.stage) {
    case 'prepare':
      return { title: label('准备保存'), detail: item };
    case 'download':
    case 'convert': {
      const { loaded, total } = task;
      const known = total !== undefined && total > 0 && total >= loaded;
      const percent = known ? Math.floor(100 * loaded / total) : undefined;
      if (task.stage === 'convert') {
        return { title: '正在生成 GIF', detail: detail(known ? `${loaded} / ${total} 帧` : `${loaded} 帧`), percent };
      }
      return { title: label('正在下载'), detail: detail(known ? bytes(loaded) + ' / ' + bytes(total) : bytes(loaded)), percent };
    }
    case 'save':
      return { title: '正在入库', detail: detail(bytes(task.size)) };
    case 'done':
      return { title: '已保存', detail: task.count > 1 ? task.saved + ' 项' : media };
    case 'error':
      return { title: task.saved ? `已保存 ${task.saved} / ${task.count} 项，部分失败` : '保存失败', detail: task.error ?? '' };
  }
}
