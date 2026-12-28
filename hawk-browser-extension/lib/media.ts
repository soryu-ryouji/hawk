import { artworkSite, sourcePage } from './originals.ts';
import { xVideoPost, xVideoPosterKey } from './x-video.ts';

export type MediaSource = {
  url: string;
  pageUrl: string;
} & (
  | { kind: 'image' }
  | { kind: 'ugoira'; id: string }
  | { kind: 'x-video' | 'pixiv-video'; poster: string }
);

// X 在鼠标按下时记录当前帖的媒体。Pixiv 在确认投放后才按作品编号获取全部页。
export type MediaGroup = { site: 'x'; items: MediaSource[] } | { site: 'pixiv' };

// 动图的列表图常常只有作品编号和 square/master 后缀，没有普通插画的 _p0。
export function ugoiraId(src: string) {
  if (!/^https:\/\/i(?:-cf|-f)?\.pximg\.net\//i.test(src)) return;
  const path = URL.parse(src)?.pathname;
  return path?.match(/^\/(?:c\/[^/]+\/)?(?:img-master|custom-thumb|img-original)\/img\/(?:\d+\/)+(\d+)_(?:ugoira\d+(?:_\w+)?|(?:square|master|custom)\d+)\.(?:jpe?g|png|gif|webp|avif)$/i)?.[1];
}

export function pixivPageId(pageUrl: string) {
  const page = URL.parse(pageUrl);
  if (page && artworkSite(page.hostname) === 'pixiv') return page.pathname.match(/^\/(?:\w+\/)?artworks\/(\d+)\/?$/)?.[1];
}

/** 只记录用户命中的媒体和来源，下载留到点击保存之后。video 的 poster 可以为空。 */
export function mediaSource(url: string, pageUrl: string, link?: string, poster?: string): MediaSource {
  const site = artworkSite(URL.parse(pageUrl)?.hostname ?? '');
  const id = ugoiraId(url) ?? (poster && ugoiraId(poster));
  if (id) {
    return { kind: 'ugoira', id, url, pageUrl: site === 'pixiv' ? 'https://www.pixiv.net/artworks/' + id : pageUrl };
  }
  if (poster !== undefined && site === 'pixiv') return { kind: 'pixiv-video', url, pageUrl, poster };
  if (poster !== undefined || xVideoPosterKey(url)) {
    const post = site === 'x' && link && xVideoPost(link) && URL.parse(link);
    return { kind: 'x-video', url, poster: poster ?? url, pageUrl: post ? post.origin + post.pathname : pageUrl };
  }
  return { kind: 'image', url, pageUrl: sourcePage(url, pageUrl, link) };
}
