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

/** 从按下到打开面板，轮播可能才加载完整列表或切换清晰度。只接纳同帖、同图的更完整分组。 */
export function refreshPhotoGroup(element: MediaElement, source: MediaSource, previous?: MediaGroup) {
  if (source.kind !== 'image' || !(element instanceof HTMLImageElement) || !element.isConnected || previous?.site === 'pixiv') return previous;
  const selected = artworkFromUrl(source.url);
  if (selected?.site !== 'x') return previous;
  const current = artworkFromUrl(element.currentSrc || element.src);
  if (current?.site !== 'x' || current.id !== selected.id) return previous;
  const next = dragGroup(element, source);
  if (next?.site !== 'x' || next.items.length <= (previous?.items.length ?? 0)) return previous;
  const post = xPostLink(previous?.items[0]?.pageUrl ?? source.pageUrl);
  if (post && post.id !== xPostLink(next.items[0]?.pageUrl)?.id) return previous;
  return next;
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
  const media = xPostMedia(element, post?.base ?? source.pageUrl, selected);
  const items = media && media.length > 1 ? media : undefined;

  const visible = new Map<string, MediaSource>();
  const positions = new Map<string, number>();
  // 有些独立看图页没有 article，只允许同一帖号的明确媒体链接参与。
  const nodes = owner?.querySelectorAll<HTMLImageElement | HTMLVideoElement>('img,video') ??
    (post ? document.querySelectorAll<HTMLImageElement | HTMLVideoElement>(
      `a[href*="/status/${post.id}/photo/"] img,a[href*="/status/${post.id}/video/"] video`) : []);
  if (items && nodes.length <= items.length && !items.some((item) => item.kind === 'x-video' && !xVideoKey(item.url))) {
    return { site: 'x', items };
  }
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
  const occupied = new Set(positions.values());
  if (items) {
    let covered = 0;
    for (const item of items) {
      const key = mediaKey(item);
      if (!key) continue;
      const preview = visible.get(key);
      if (!preview) continue;
      covered++;
      if (item.kind === 'x-video' && !xVideoKey(item.url) && xVideoKey(preview.url)) item.url = preview.url;
      visible.set(key, item);
    }
    // 组件可能只有部分预览。页面列表更长、覆盖原列表且每项都有同帖的独立页码时才采用。
    if (!post || visible.size <= items.length || covered !== items.length || occupied.size !== visible.size) {
      return { site: 'x', items };
    }
  }
  if (!visible.has(selected) || visible.size < 2 || occupied.size !== positions.size) return;
  // DOM 顺序可能和原始页码不同。已有链接占用的序号不能分配给其他素材。
  let next = 1;
  for (const key of visible.keys()) {
    if (positions.has(key)) continue;
    while (occupied.has(next)) next++;
    positions.set(key, next++);
  }
  const group = Array.from(visible).sort(([a], [b]) => positions.get(a)! - positions.get(b)!).map(([key, item]) => {
    const type = item.kind === 'image' ? 'photo' : 'video';
    return post ? { ...item, pageUrl: `${post.base}/${type}/${positions.get(key)}` } : item;
  });
  return { site: 'x', items: group };
}
