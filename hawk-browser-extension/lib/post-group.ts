import type { MediaGroup, MediaSource } from './media';
import { artworkFromUrl, artworkSite } from './originals';
import { pageSource, xPostSelector, type MediaElement } from './page-media';
import { xPostMedia } from './x-post';
import { xPostLink, xVideoKey, xVideoPosterKey } from './x-video';

function mediaKey(source: MediaSource) {
  if (source.kind === 'x-video') return xVideoPosterKey(source.poster) ?? xVideoKey(source.url);
  const art = artworkFromUrl(source.url);
  if (art?.site === 'x') return 'photo:' + art.id;
}

// 透明链接有时和图片同级。只看当前格，不向上跨过其他媒体格。
function itemLink(element: Element) {
  const direct = xPostLink(element.closest('a')?.href);
  if (direct) return direct;
  const cell = element.parentElement;
  if (!cell || cell.matches(xPostSelector)) return;
  const links = cell.querySelectorAll<HTMLAnchorElement>(':scope > a[href*="/status/"]');
  if (links.length === 1) return xPostLink(links[0]?.href);
}

/** 仅在当前帖子内查找，排除头像、相邻帖、嵌套的引用帖，合并同一视频的封面和播放器。 */
export function dragGroup(element: MediaElement, source: MediaSource): MediaGroup | undefined {
  const site = artworkSite(location.hostname);
  if (site === 'pixiv' && source.kind === 'image' && artworkFromUrl(source.url)?.site === 'pixiv') return { site: 'pixiv' };
  if (site !== 'x' || element instanceof HTMLCanvasElement) return;
  const selected = mediaKey(source);
  if (!selected) return;
  const owner = element.closest(xPostSelector);
  const timestamp = owner?.querySelector('time');
  const post = itemLink(element) ?? (timestamp?.closest(xPostSelector) === owner ? xPostLink(timestamp?.closest('a')?.href) : undefined)
    ?? xPostLink(source.pageUrl);
  const items = xPostMedia(element, post?.base ?? source.pageUrl, selected);
  if (items && items.length > 1 && !items.some((item) => item.kind === 'x-video' && !xVideoKey(item.url))) return { site: 'x', items };

  const visible = new Map<string, MediaSource>();
  const positions = new Map<string, number>();
  // 有些独立看图页没有 article，只允许同一帖号的明确媒体链接参与。
  const nodes = owner?.querySelectorAll<HTMLImageElement | HTMLVideoElement>('img,video') ??
    (post ? document.querySelectorAll<HTMLImageElement | HTMLVideoElement>(
      `a[href*="/status/${post.id}/photo/"] img,a[href*="/status/${post.id}/video/"] video`) : []);
  for (const node of nodes) {
    if (node.closest(xPostSelector) !== owner) continue;
    const link = itemLink(node);
    if ((!owner && !link?.index) || (link && post && link.id !== post.id)) continue;
    const item = node === element ? source : pageSource(node);
    if (!item) continue;
    const key = mediaKey(item);
    if (!key) continue;
    if (link?.index) positions.set(key, link.index);
    if (!visible.has(key) || xVideoKey(item.url)) visible.set(key, item);
  }
  if (items && items.length > 1) {
    for (const item of items) {
      if (item.kind !== 'x-video' || xVideoKey(item.url)) continue;
      const video = visible.get(mediaKey(item) ?? '');
      if (video && xVideoKey(video.url)) item.url = video.url;
    }
    return { site: 'x', items };
  }
  if (!visible.has(selected) || visible.size < 2 || visible.size > 4) return;
  // DOM 顺序可能和原始页码不同。已有链接占用的序号不能分配给其他素材。
  const occupied = new Set(positions.values());
  if (occupied.size !== positions.size) return;
  const free = [1, 2, 3, 4].filter((index) => !occupied.has(index));
  for (const key of visible.keys()) if (!positions.has(key)) positions.set(key, free.shift()!);
  const group = Array.from(visible).sort(([a], [b]) => positions.get(a)! - positions.get(b)!).map(([key, item]) => {
    const type = item.kind === 'image' ? 'photo' : 'video';
    return post ? { ...item, pageUrl: `${post.base}/${type}/${positions.get(key)}` } : item;
  });
  return { site: 'x', items: group };
}
