import type { MediaSource } from './media.ts';
import { artworkFromUrl } from './originals.ts';
import { gifUrl, highestMp4, playerData, streamKey, tweetContent, xPostLink, xVideoKey, xVideoPost, xVideoPosterKey, xVideoSource } from './x-video.ts';

export const requestPost = 'hawk:x-post-request';
export const responsePost = 'hawk:x-post-response';

export type Post = { id?: string; link?: string; items: { url: string; poster?: string }[] };

/** 播放器组件和已加载的帖子用相同的规则提取媒体，不保留原始帖子。 */
export function projectPost({ id, media }: ReturnType<typeof tweetContent>): Post | undefined {
  if (!Array.isArray(media) || !media.length) return;
  const items: Post['items'] = [];
  for (const item of media) {
    const src = item?.media_url_https;
    const key = xVideoPosterKey(src);
    if (key || item?.video_info || item?.type === 'video' || item?.type === 'animated_gif') {
      const variants = item?.video_info?.variants;
      const mp4 = key?.startsWith('tweet_video:') ? gifUrl(key) : highestMp4(key ?? '', [variants]);
      // 播放列表仅用来标识缺少 MP4 的原因，不下载列表及分片。
      const playlist = !mp4 && Array.isArray(variants) ? variants.find((v) =>
        streamKey(v?.url) && (!key || streamKey(v.url) === key))?.url : undefined;
      const poster = key ? src! : '';
      const url = mp4 ?? playlist ?? poster;
      if (!url) return;
      items.push({ url, poster });
    } else {
      if (!src || artworkFromUrl(src)?.site !== 'x') return;
      items.push({ url: src });
    }
  }
  const link = xPostLink(media[0]?.expanded_url);
  const owner = id ?? link?.id;
  if (owner && media.some((item) => {
    const post = xPostLink(item?.expanded_url);
    return post && post.id !== owner;
  })) return;
  return { id: owner, link: link?.base, items };
}

function itemKey(item: Post['items'][number]) {
  return item.poster === undefined ? photoKey(item.url) : xVideoPosterKey(item.poster) ?? xVideoKey(item.url) ?? streamKey(item.url);
}

/** 同一帖子可能先返回一张预览，再返回整组。仅选用覆盖已有媒体的完整列表，不拼接两组。 */
export function completePost(first: Post | undefined, next: Post | undefined) {
  if (!first) return next;
  if (!next || !first.id || next.id !== first.id) return first;
  const [full, partial] = first.items.length >= next.items.length ? [first, next] : [next, first];
  const keys = new Set(full.items.map(itemKey));
  const videos = new Map<string, string>();
  for (const item of partial.items) {
    if (!keys.has(itemKey(item))) return first;
    const key = item.poster !== undefined && xVideoKey(item.url);
    if (key && !videos.has(key)) videos.set(key, item.url);
  }
  if (!videos.size) return full;
  const items = full.items.map((item) => {
    if (item.poster === undefined || xVideoKey(item.url)) return item;
    const url = videos.get(itemKey(item) ?? '');
    return url ? { ...item, url } : item;
  });
  return { ...full, items };
}

/** 仅投影最近一层帖子的媒体字段。引用帖与外层帖的实体列表始终分开。 */
export function componentPost(element: Element, posts?: ReadonlyMap<string, Post>, requestedId?: string): Post | undefined {
  let result: Post | undefined;
  for (const { props, post } of playerData(element)) {
    // 轮播容器有时单独持有 mediaItems，子节点的 tweet 仅包含首图。
    const projected = post && projectPost(post);
    requestedId = post?.id ?? projected?.id ?? requestedId;
    if (projected) result = completePost(result, { ...projected, id: requestedId });
    if (Array.isArray(props.mediaItems)) {
      result = completePost(result, projectPost({ id: requestedId, media: props.mediaItems }));
    }
  }
  return completePost(result, requestedId ? posts?.get(requestedId) : undefined);
}

function photoKey(url: string) {
  const art = typeof url === 'string' && url.startsWith('https://') && artworkFromUrl(url);
  if (art && art.site === 'x') return 'photo:' + art.id;
}

/** 页面事件可被网页伪造，隔离脚本必须重新核对媒体域名、所选媒体及帖子编号。 */
function checkedMedia(post: Post, pageUrl: string, selected: string) {
  if (!Array.isArray(post?.items) || !post.items.length) return;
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
      const urlKey = xVideoKey(url) ?? streamKey(url);
      const key = poster ? xVideoPosterKey(poster) : urlKey;
      if (!key || (url !== poster && urlKey !== key)) return;
      if (!sources.has(key)) sources.set(key, { kind: 'x-video', url, poster, pageUrl: base + '/video/' + (index + 1) });
    }
  }
  if (sources.has(selected)) return Array.from(sources.values());
}

function readPost(element: Element, id?: string) {
  let result: Post | undefined;
  const receive = (event: Event) => {
    const detail = (event as CustomEvent<string>).detail;
    if (typeof detail !== 'string') return;
    try {
      result = JSON.parse(detail);
    } catch {
      // 非法页面响应不参与收集。
    }
  };
  element.addEventListener(responsePost, receive);
  element.dispatchEvent(new CustomEvent(requestPost, { detail: id }));
  element.removeEventListener(responsePost, receive);
  return result;
}

/** 无媒体键时，按同帖的明确序号或唯一媒体定位。仅在网页能独立确认帖号时按帖号查询索引。 */
export function linkedVideo(element: HTMLVideoElement, pageUrl: string, confirmed = false) {
  const link = xVideoPost(pageUrl);
  if (!link) return;
  const post = readPost(element, confirmed ? link.id : undefined);
  if (!post || (post.id ?? xPostLink(post.link)?.id) !== link.id || !Array.isArray(post.items)) return;
  const index = link.index ?? (post.items.length === 1 ? 1 : undefined);
  if (!index) return;
  const item = post.items[index - 1];
  const key = xVideoKey(item?.url) ?? streamKey(item?.url);
  const expected = xVideoPosterKey(element.poster) ?? streamKey(element.currentSrc || element.src);
  if (!key || item?.poster === undefined || (expected && key !== expected)) return;
  return checkedMedia(post, pageUrl, key)?.find((source) =>
    source.kind === 'x-video' && xVideoPost(source.pageUrl)?.index === index && source.url === item.url);
}

export function xPostMedia(element: HTMLVideoElement | HTMLImageElement, pageUrl: string, resolvedKey?: string): MediaSource[] | undefined {
  const src = element.currentSrc || element.src;
  const poster = 'poster' in element ? element.poster : src;
  const selected = photoKey(src) ?? xVideoPosterKey(poster) ?? xVideoKey(src) ?? resolvedKey ?? (!poster && xVideoKey(xVideoSource(element)));
  if (!selected) return;
  const post = readPost(element, xPostLink(pageUrl)?.id);
  if (post) return checkedMedia(post, pageUrl, selected);
}
