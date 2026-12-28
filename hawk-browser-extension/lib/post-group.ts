import type { MediaGroup, MediaSource } from './media';
import { artworkFromUrl, artworkSite } from './originals';
import { pageSource, type MediaElement } from './page-media';
import { xPostMedia } from './x-post';
import { xPostLink, xVideoKey, xVideoPosterKey } from './x-video';

const ownerSelector = 'article,[data-testid="tweet"],[data-testid="quoteTweet"],div[role="link"]:has(time)';

function mediaKey(source: MediaSource) {
  if (source.kind === 'x-video') return xVideoPosterKey(source.poster) ?? xVideoKey(source.url);
  const art = artworkFromUrl(source.url);
  if (art?.site === 'x') return 'photo:' + art.id;
}

// 透明链接有时和图片同级。只看当前格，不向上跨过其他媒体格。
function itemLink(element: Element) {
  return xPostLink(element.closest('a')?.href) ??
    xPostLink(element.parentElement?.querySelector<HTMLAnchorElement>(':scope > a[href*="/status/"]')?.href);
}

/** 仅在当前帖子内查找，排除头像、相邻帖、嵌套的引用帖，合并同一视频的封面和播放器。 */
export function dragGroup(element: MediaElement, source: MediaSource): MediaGroup | undefined {
  const site = artworkSite(location.hostname);
  if (site === 'pixiv' && source.kind === 'image' && artworkFromUrl(source.url)?.site === 'pixiv') return { site: 'pixiv' };
  if (site !== 'x' || element instanceof HTMLCanvasElement) return;
  const selected = mediaKey(source);
  if (!selected) return;
  const owner = element.closest(ownerSelector);
  const timestamp = owner?.querySelector('time');
  const post = itemLink(element) ?? (timestamp?.closest(ownerSelector) === owner ? xPostLink(timestamp?.closest('a')?.href) : undefined)
    ?? xPostLink(source.pageUrl);
  const items = xPostMedia(element, post?.base ?? source.pageUrl);
  if (items?.length === 1) return;
  if (items && !items.some((item) => item.kind === 'x-video' && !xVideoKey(item.url))) return { site: 'x', items };

  const visible = new Map<string, MediaSource>();
  if (owner) {
    for (const node of owner.querySelectorAll<HTMLImageElement | HTMLVideoElement>('img,video')) {
      if (node.closest(ownerSelector) !== owner) continue;
      const link = itemLink(node);
      if (link && post && link.id !== post.id) continue;
      const item = node === element ? source : pageSource(node);
      if (!item) continue;
      const key = mediaKey(item);
      if (!key || (visible.has(key) && !xVideoKey(item.url))) continue;
      visible.set(key, item);
    }
  }
  if (items) {
    for (const item of items) {
      if (item.kind !== 'x-video' || xVideoKey(item.url)) continue;
      const video = visible.get(mediaKey(item) ?? '');
      if (video && xVideoKey(video.url)) item.url = video.url;
    }
    return { site: 'x', items };
  }
  if (!visible.has(selected) || visible.size < 2 || visible.size > 4) return;
  const group = Array.from(visible.values(), (item, index) => {
    const type = item.kind === 'image' ? 'photo' : 'video';
    return post ? { ...item, pageUrl: `${post.base}/${type}/${index + 1}` } : item;
  });
  return { site: 'x', items: group };
}
