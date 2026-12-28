import type { OnProgress } from './download-progress.ts';
import { downloadFile, fetchMetadata, HttpError, withTimeout, type DownloadOptions } from './resume.ts';

type Artwork =
  | { site: 'x'; id: string; format: 'jpg' | 'png' }
  | { site: 'pixiv'; id: string; page: number; original: boolean };

export function artworkSite(host: string) {
  if (/^(?:(?:www|mobile)\.)?(?:twitter|x)\.com$/.test(host)) return 'x';
  if (/^(?:www\.)?pixiv\.net$/.test(host)) return 'pixiv';
  return null;
}

/** 只识别静态作品图。视频封面和动图由 media.ts 单独处理。 */
export function artworkFromUrl(src: string): Artwork | null {
  if (!/^https?:\/\//i.test(src)) return null;
  const url = URL.parse(src);
  if (!url || url.username || url.password || url.port) return null;
  if (url.hostname === 'pbs.twimg.com') {
    const match = /^\/media\/([\w-]+)(?:\.(jpe?g|png|webp|avif))?(?::(?:thumb|small|medium|large|orig|\d+x\d+))?$/i.exec(url.pathname);
    if (!match) return null;
    const format = url.searchParams.get('format') || match[2];
    return { site: 'x', id: match[1]!, format: format?.toLowerCase() === 'png' ? 'png' : 'jpg' };
  }
  if (!/^i(?:-cf|-f)?\.pximg\.net$/.test(url.hostname)) return null;
  const match = /^\/(?:c\/[^/]+\/)?(?:img-master|custom-thumb|img-original)\/img\/(?:\d+\/)+(\d+)_p(\d+)(?:_(?:master|square|custom)\d+)?\.(?:jpe?g|png|gif|webp|avif)$/i.exec(url.pathname);
  if (!match) return null;
  return {
    site: 'pixiv',
    id: match[1]!,
    page: Number(match[2]),
    original: url.pathname.startsWith('/img-original/') && /_p\d+\.\w+$/i.test(url.pathname),
  };
}

/** 优先记录可回访的作品页，保留 X 多图帖的照片序号。 */
export function sourcePage(src: string, pageUrl: string, linkUrl?: string) {
  const site = artworkSite(URL.parse(pageUrl)?.hostname ?? '');
  if (!site) return pageUrl;
  const art = artworkFromUrl(src);
  if (!art || art.site !== site) return pageUrl;
  if (art.site === 'pixiv') return 'https://www.pixiv.net/artworks/' + art.id;
  const link = linkUrl && URL.parse(linkUrl);
  if (link && link.protocol === 'https:' && artworkSite(link.hostname) === 'x' && /^\/\w+\/status\/\d+(?:\/photo\/\d+)?\/?$/.test(link.pathname)) {
    return link.origin + link.pathname;
  }
  return pageUrl;
}

type PixivPage = { urls?: { original?: string } };

async function fetchPixivPages(art: Extract<Artwork, { site: 'pixiv' }>, pageUrl: string | undefined, signal: AbortSignal) {
  const onPixiv = pageUrl && artworkSite(URL.parse(pageUrl)?.hostname ?? '') === 'pixiv';
  const result = await fetchMetadata('https://www.pixiv.net/ajax/illust/' + art.id + '/pages',
    onPixiv ? 'include' : 'omit', signal, '无法读取 Pixiv 作品，请确认已登录且有权查看原图') as { error?: boolean; body?: PixivPage[] } | null;
  if (result?.error || !Array.isArray(result?.body) || art.page >= result.body.length) {
    throw new Error('未找到 Pixiv 作品第 ' + (art.page + 1) + ' 张，请确认登录状态和作品权限');
  }
  return result.body;
}

// 同一作品各页的原始格式可能不同。逐项核对作品编号和页码，不从缩略图拼接地址。
function pixivOriginal(page: PixivPage | undefined, id: string, index: number) {
  const url = page?.urls?.original;
  if (typeof url === 'string' && url.startsWith('https://')) {
    const original = artworkFromUrl(url);
    if (original?.site === 'pixiv' && original.original && original.id === id && original.page === index) return url;
  }
  throw new Error('未找到 Pixiv 作品第 ' + (index + 1) + ' 张的原图，请确认登录状态和作品权限');
}

/** 整组保存前一次取得并验证全部页，原图地址可直接交给单张下载流程。 */
export async function pixivPages(src: string, pageUrl: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const art = artworkFromUrl(src);
  if (art?.site !== 'pixiv') throw new Error('无法识别 Pixiv 插画');
  const pages = await fetchPixivPages(art, pageUrl, withTimeout(30_000, signal));
  return Array.from(pages, (page, index) => pixivOriginal(page, art.id, index));
}

/** 所有保存入口都在用户提交后才发起原图请求。识别到作品时禁止用预览图代替原图。 */
export async function downloadImage(src: string, pageUrl?: string, onProgress?: OnProgress, options?: DownloadOptions) {
  const art = artworkFromUrl(src);
  const signal = withTimeout(30_000, options?.signal);
  const cached = options?.cache.checkpoint?.url;
  const read = (url: string) => downloadFile(url, (art ? '原图' : '图片') + '下载失败 ' + new URL(src).host, {
    signal, cache: options?.cache, onProgress, redirect: art ? 'error' : 'follow',
  });
  let file: Blob;
  if (art?.site === 'x') {
    const original = (format: string) => 'https://pbs.twimg.com/media/' + art.id + '?format=' + format + '&name=orig';
    const alternate = original(art.format === 'jpg' ? 'png' : 'jpg');
    // 时间线 WebP 和 JPEG 预览可能来自 PNG。只切换原图格式，不降低尺寸。
    try {
      file = await read(cached === alternate ? alternate : original(art.format));
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      file = await read(cached === alternate ? original(art.format) : alternate);
    }
  } else {
    let url = src;
    if (art && !art.original) {
      const known = cached && artworkFromUrl(cached);
      if (cached && known && known.site === 'pixiv' && known.original && known.id === art.id && known.page === art.page) {
        url = cached;
      } else {
        const pages = await fetchPixivPages(art, pageUrl, signal);
        url = pixivOriginal(pages[art.page], art.id, art.page);
      }
    }
    file = await read(url);
  }
  if (!file.size || (art && !file.type.startsWith('image/')) || file.type.startsWith('text/html')) {
    throw new Error('网站未返回有效原图，请稍后重试');
  }
  return file;
}
