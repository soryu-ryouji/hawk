import type { MediaSource } from './media.ts';
import { artworkFromUrl } from './originals.ts';
import { gifUrl, highestMp4, playerFiber, tweetContent, xPostLink, xVideoKey, xVideoPosterKey, xVideoSource } from './x-video.ts';

export const requestPost = 'hawk:x-post-request';
export const responsePost = 'hawk:x-post-response';

type Post = { id?: string; link?: string; items: { url: string; poster?: string }[] };

/** 仅投影最近一层帖子的媒体字段。引用帖与外层帖的实体列表始终分开。 */
export function componentPost(element: Element): Post | undefined {
  let fiber = playerFiber(element);
  for (let depth = 0; fiber && depth < 48; depth++, fiber = fiber.return) {
    const tweet = fiber.memoizedProps?.tweet;
    if (!tweet) continue;
    const { id, media } = tweetContent(tweet);
    if (!Array.isArray(media) || !media.length || media.length > 4) return;
    const items: Post['items'] = [];
    for (const item of media) {
      const src = item?.media_url_https;
      const key = xVideoPosterKey(src);
      if (key || item?.video_info || item?.type === 'video' || item?.type === 'animated_gif') {
        if (src && !key) return;
        const mp4 = key?.startsWith('tweet_video:') ? gifUrl(key) : highestMp4(key ?? '', [item.video_info?.variants]);
        if (!mp4 && !src) return;
        // 只有流媒体时仍保留这一项，供保存时报告失败，禁止改存封面。
        items.push({ url: mp4 ?? src!, poster: src ?? '' });
      } else {
        if (!src || artworkFromUrl(src)?.site !== 'x') return;
        items.push({ url: src });
      }
    }
    return { id, link: xPostLink(media[0]?.expanded_url)?.base, items };
  }
}

function photoKey(url: string) {
  const art = typeof url === 'string' && url.startsWith('https://') && artworkFromUrl(url);
  if (art && art.site === 'x') return 'photo:' + art.id;
}

/** 页面事件可被网页伪造，隔离脚本必须重新核对媒体域名、所选媒体及帖子编号。 */
function checkedMedia(post: Post, pageUrl: string, selected: string) {
  if (!Array.isArray(post?.items) || !post.items.length || post.items.length > 4) return;
  const page = xPostLink(pageUrl);
  const link = xPostLink(post.link);
  const id = post.id ?? link?.id ?? page?.id;
  if (typeof id !== 'string' || !/^\d+$/.test(id) || (page && page.id !== id) || (link && link.id !== id)) return;
  const base = page?.base ?? link?.base ?? 'https://x.com/i/web/status/' + id;
  const sources = new Map<string, MediaSource>();
  for (const [index, item] of post.items.entries()) {
    if (typeof item?.url !== 'string') return;
    const { url, poster } = item;
    if (poster === undefined) {
      const key = photoKey(url);
      if (!key) return;
      if (!sources.has(key)) sources.set(key, { kind: 'image', url, pageUrl: base + '/photo/' + (index + 1) });
    } else {
      if (typeof poster !== 'string') return;
      const key = poster ? xVideoPosterKey(poster) : xVideoKey(url);
      if (!key || (url !== poster && xVideoKey(url) !== key)) return;
      if (!sources.has(key)) sources.set(key, { kind: 'x-video', url, poster, pageUrl: base + '/video/' + (index + 1) });
    }
  }
  if (sources.has(selected)) return Array.from(sources.values());
}

export function xPostMedia(element: HTMLVideoElement | HTMLImageElement, pageUrl: string): MediaSource[] | undefined {
  const src = element.currentSrc || element.src;
  const poster = 'poster' in element ? element.poster : src;
  const selected = photoKey(src) ?? xVideoPosterKey(poster) ?? xVideoKey(src) ?? (!poster && xVideoKey(xVideoSource(element)));
  if (!selected) return;
  let result: MediaSource[] | undefined;
  const receive = (event: Event) => {
    const detail = (event as CustomEvent<string>).detail;
    if (typeof detail !== 'string' || detail.length > 65536) return;
    try {
      result = checkedMedia(JSON.parse(detail), pageUrl, selected);
    } catch {
      // 非法页面响应不参与收集。
    }
  };
  element.addEventListener(responsePost, receive);
  element.dispatchEvent(new CustomEvent(requestPost));
  element.removeEventListener(responsePost, receive);
  return result;
}
