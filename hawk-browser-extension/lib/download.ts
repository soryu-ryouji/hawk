import { downloadBlob, type OnProgress } from './download-progress.ts';
import type { MediaSource } from './media.ts';
import { downloadImage } from './originals.ts';
import { downloadUgoira } from './ugoira.ts';
import { resolveXVideo } from './x-video.ts';

async function downloadVideo(url: string, onProgress?: OnProgress) {
  const response = await fetch(url, { credentials: 'omit', redirect: 'error' });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error('视频下载失败（HTTP ' + response.status + '）');
  }
  const file = await downloadBlob(response, onProgress);
  // 拒绝播放器返回的静态封面、流媒体播放列表及登录页。
  if (file.size < 16 || (await file.slice(4, 8).text()) !== 'ftyp') throw new Error('网站未返回完整的 MP4 视频');
  return file.type === 'video/mp4' ? file : file.slice(0, file.size, 'video/mp4');
}

export async function downloadMedia(source: MediaSource, onProgress?: OnProgress) {
  const { url, pageUrl } = source;
  switch (source.kind) {
    case 'x-video':
      return downloadVideo(await resolveXVideo(pageUrl, source.poster, url), onProgress);
    case 'pixiv-video':
      if (!/^https:\/\/(?:[\w-]+\.)*(?:pximg\.net|pixiv\.net)\/[^?#]+\.mp4(?:[?#]|$)/i.test(url)) {
        throw new Error('找不到 Pixiv 的 MP4 文件');
      }
      return downloadVideo(url, onProgress);
    case 'ugoira':
      return downloadUgoira(source.id, pageUrl, onProgress);
    case 'image':
      if (!/^(?:data:image\/|https?:\/\/)/i.test(url)) throw new Error('不支持的图片地址');
      return downloadImage(url, pageUrl, onProgress);
  }
}
