import type { MediaSource } from './media.ts';
import { downloadImage } from './originals.ts';
import { downloadUgoira } from './ugoira.ts';
import { resolveXVideo } from './x-video.ts';

const uploadLimit = 256 * 1024 * 1024; // 桌面端对整个 multipart 请求的上限

async function downloadVideo(url: string) {
  const response = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(120_000) });
  if (response.status !== 200) throw new Error('视频下载失败（HTTP ' + response.status + '）');
  if (Number(response.headers.get('Content-Length')) >= uploadLimit) {
    await response.body?.cancel();
    throw new Error('视频超出 256 MiB 上传限制');
  }
  const file = await response.blob();
  if (file.size >= uploadLimit) throw new Error('视频超出 256 MiB 上传限制');
  // 拒绝播放器返回的静态封面、流媒体播放列表及登录页。
  if (file.size < 16 || (await file.slice(4, 8).text()) !== 'ftyp') throw new Error('网站未返回完整的 MP4 视频');
  return file;
}

export async function downloadMedia(source: MediaSource) {
  const { url, pageUrl } = source;
  switch (source.kind) {
    case 'x-video':
      return downloadVideo(await resolveXVideo(pageUrl, source.poster, url));
    case 'pixiv-video':
      if (!/^https:\/\/(?:[\w-]+\.)*(?:pximg\.net|pixiv\.net)\/[^?#]+\.mp4(?:[?#]|$)/i.test(url)) {
        throw new Error('找不到 Pixiv 的 MP4 文件');
      }
      return downloadVideo(url);
    case 'ugoira':
      return downloadUgoira(source.id, pageUrl);
    case 'image':
      if (!/^(?:data:image\/|https?:\/\/)/i.test(url)) throw new Error('不支持的图片地址');
      return downloadImage(url, pageUrl);
  }
}
