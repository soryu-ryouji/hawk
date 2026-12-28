type Artwork =
  | { site: 'x'; id: string; format: 'jpg' | 'png' }
  | { site: 'pixiv'; id: string; page: number; original: boolean };

export function artworkSite(host: string) {
  if (/^(?:(?:www|mobile)\.)?(?:twitter|x)\.com$/.test(host)) return 'x';
  if (/^(?:www\.)?pixiv\.net$/.test(host)) return 'pixiv';
  return null;
}

/** 只识别作品图，头像、头图、视频封面等保持网页提供的地址。 */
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

async function pixivOriginal(art: Extract<Artwork, { site: 'pixiv' }>, pageUrl: string | undefined, signal: AbortSignal) {
  // 缩略图扩展名不代表原文件格式。通过作品页列表取得所选页的真实地址。
  const onPixiv = pageUrl && artworkSite(URL.parse(pageUrl)?.hostname ?? '') === 'pixiv';
  const res = await fetch('https://www.pixiv.net/ajax/illust/' + art.id + '/pages', {
    credentials: onPixiv ? 'include' : 'omit',
    redirect: 'error',
    signal,
  });
  if (!res.ok) throw new Error('无法读取 Pixiv 作品（HTTP ' + res.status + '），请确认已登录且有权查看原图');
  const result = await res.json().catch(() => null) as { error?: boolean; body?: { urls?: { original?: string } }[] } | null;
  const url = !result?.error && Array.isArray(result?.body) && result.body[art.page]?.urls?.original;
  if (typeof url === 'string' && url.startsWith('https://')) {
    const original = artworkFromUrl(url);
    if (original?.site === 'pixiv' && original.original && original.id === art.id && original.page === art.page) return url;
  }
  throw new Error('未找到 Pixiv 作品第 ' + (art.page + 1) + ' 张的原图，请确认登录状态和作品权限');
}

/** 所有保存入口都在用户提交后才发起原图请求。识别到作品时禁止用预览图代替原图。 */
export async function downloadImage(src: string, pageUrl?: string) {
  const art = artworkFromUrl(src);
  const signal = AbortSignal.timeout(30_000);
  const options: RequestInit = { credentials: 'omit', redirect: art ? 'error' : 'follow', signal };
  let res: Response;
  if (art?.site === 'x') {
    const original = (format: string) => 'https://pbs.twimg.com/media/' + art.id + '?format=' + format + '&name=orig';
    res = await fetch(original(art.format), options);
    // 时间线 WebP 和 JPEG 预览可能来自 PNG。只切换原图格式，不降低尺寸。
    if (res.status === 404) res = await fetch(original(art.format === 'jpg' ? 'png' : 'jpg'), options);
  } else {
    const url = art && !art.original ? await pixivOriginal(art, pageUrl, signal) : src;
    res = await fetch(url, options);
  }
  if (!res.ok) throw new Error((art ? '原图' : '图片') + '下载失败：HTTP ' + res.status + '（' + new URL(src).host + '）');
  const file = await res.blob();
  if (art && (!file.size || !file.type.startsWith('image/'))) throw new Error('网站未返回有效原图，请稍后重试');
  return { file, original: !!art };
}
