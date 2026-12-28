import type { OnProgress } from './download-progress.ts';
import type { MediaSource } from './media.ts';
import { downloadImage } from './originals.ts';
import { downloadFile, isRetryable, type DownloadOptions } from './resume.ts';
import { downloadUgoira } from './ugoira.ts';
import { resolveXVideo } from './x-video.ts';

async function downloadVideo(url: string, onProgress?: OnProgress, options?: DownloadOptions) {
  const file = await downloadFile(url, '视频下载失败', { ...options, onProgress, idleMs: 60_000 });
  // 拒绝播放器返回的静态封面、流媒体播放列表及登录页。
  if (file.size < 16 || (await file.slice(4, 8).text()) !== 'ftyp') throw new Error('网站未返回完整的 MP4 视频');
  return file.type === 'video/mp4' ? file : file.slice(0, file.size, 'video/mp4');
}

async function download(source: MediaSource, onProgress?: OnProgress, options?: DownloadOptions) {
  const { url, pageUrl } = source;
  switch (source.kind) {
    case 'x-video':
      return downloadVideo(await resolveXVideo(pageUrl, source.poster, url), onProgress, options);
    case 'pixiv-video':
      if (!/^https:\/\/(?:[\w-]+\.)*(?:pximg\.net|pixiv\.net)\/[^?#]+\.mp4(?:[?#]|$)/i.test(url)) {
        throw new Error('找不到 Pixiv 的 MP4 文件');
      }
      return downloadVideo(url, onProgress, options);
    case 'ugoira':
      return downloadUgoira(source.id, pageUrl, onProgress, options);
    case 'image':
      if (!/^(?:data:image\/|https?:\/\/)/i.test(url)) throw new Error('不支持的图片地址');
      return downloadImage(url, pageUrl, onProgress, options);
  }
}

export async function downloadMedia(source: MediaSource, onProgress?: OnProgress, options?: DownloadOptions) {
  options?.signal.throwIfAborted();
  try {
    const file = await download(source, onProgress, options);
    options?.signal.throwIfAborted();
    return file;
  } catch (error) {
    options?.signal.throwIfAborted();
    // 已收完的响应也可能是错误页或损坏的媒体。重试时应重新下载，不能反复复用无效缓存。
    if (options?.cache.checkpoint?.complete && !isRetryable(error)) await options.cache.reset();
    throw error;
  }
}
