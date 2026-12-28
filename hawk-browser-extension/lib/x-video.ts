function secureUrl(value?: string) {
  if (!value || typeof value !== 'string') return;
  const url = URL.parse(value);
  if (url?.protocol === 'https:' && !url.username && !url.password && !url.port) return url;
}

/** 同一条 X 帖子的图片和视频共用一套序号，轮播最多 20 项。 */
export const xMediaLimit = 20;

export function xPostLink(postUrl?: string) {
  const url = secureUrl(postUrl);
  if (!url || !/^(?:(?:www|mobile)\.)?(?:twitter|x)\.com$/.test(url.hostname)) return;
  const match = /^(\/(?:\w+|i\/web)\/status\/(\d+))(?:\/(photo|video)\/([1-9]\d*))?\/?$/.exec(url.pathname);
  if (!match) return;
  const index = match[4] ? Number(match[4]) : undefined;
  if (index !== undefined && index > xMediaLimit) return;
  return { base: url.origin + match[1], id: match[2]!, kind: match[3], index };
}

export function xVideoPost(postUrl: string) {
  const post = xPostLink(postUrl);
  if (post && post.kind !== 'photo') return { id: post.id, index: post.index };
}

/** 同一视频可能有多张不同地址的封面，按媒体类型和 ID 匹配。 */
export function xVideoPosterKey(poster?: string) {
  const url = secureUrl(poster);
  if (url?.hostname !== 'pbs.twimg.com') return;
  const gif = /^\/tweet_video_thumb\/([\w-]+)(?:\.\w+)?$/.exec(url.pathname);
  if (gif) return 'tweet_video:' + gif[1];
  const video = /^\/(ext_tw_video|amplify_video)_thumb\/(\d+)\//.exec(url.pathname);
  if (video) return video[1] + ':' + video[2];
}

export function xVideoKey(src?: string) {
  const url = secureUrl(src);
  if (url?.hostname !== 'video.twimg.com') return;
  const gif = /^\/tweet_video\/([\w-]+)\.mp4$/.exec(url.pathname);
  if (gif) return 'tweet_video:' + gif[1];
  const video = /^\/(ext_tw_video|amplify_video)\/(\d+)\/(?:pu\/)?vid\/.+\.mp4$/.exec(url.pathname);
  if (video) return video[1] + ':' + video[2];
}

// 播放列表只用于确认媒体 ID，不拼接或下载播放列表及其分片。
export function streamKey(src?: string) {
  const url = secureUrl(src);
  if (url?.hostname !== 'video.twimg.com') return;
  const match = /^\/(ext_tw_video|amplify_video)\/(\d+)\/(?:pu\/)?pl\/.+\.m3u8$/.exec(url.pathname);
  if (match) return match[1] + ':' + match[2];
}

export function gifUrl(key: string) {
  return 'https://video.twimg.com/tweet_video/' + key.slice('tweet_video:'.length) + '.mp4';
}

export class MissingXVideo extends Error {}

/** 后台独立校验页面给出的地址。X 的 GIF 有稳定的 MP4 地址，视频则须匹配所选封面的媒体 ID。 */
export async function resolveXVideo(postUrl: string, poster?: string, src?: string): Promise<string> {
  const key = xVideoPosterKey(poster);
  if (key?.startsWith('tweet_video:')) return gifUrl(key);
  const sourceKey = xVideoKey(src);
  if (src && sourceKey && (!poster || key === sourceKey)) return src;
  if (streamKey(src) && (!poster || key === streamKey(src))) {
    throw new MissingXVideo('识别到 X 的 HLS 分片播放列表，未找到完整 MP4，暂不支持保存分片视频');
  }
  throw new MissingXVideo(xVideoPost(postUrl)
    ? '未找到所选 X 视频的 MP4 地址，请刷新原帖并播放后重新保存'
    : '未找到 X 视频的 MP4 地址，请打开原帖播放后从画面重新保存');
}

export const requestVideo = 'hawk:x-video-request';
export const responseVideo = 'hawk:x-video-response';

/** 只在目标元素上同步询问一次。页面事件不能触发下载，返回值须与所选媒体匹配。 */
export function xVideoSource(element: Element): string | undefined {
  const media = element as HTMLVideoElement | HTMLImageElement;
  const src = media.currentSrc || media.src;
  const poster = 'poster' in media ? media.poster : src;
  const sourceKey = xVideoKey(src);
  const key = xVideoPosterKey(poster) ?? sourceKey ?? streamKey(src);
  if (!('poster' in media) && !key) return;
  if (key?.startsWith('tweet_video:')) return gifUrl(key);
  let result: string | undefined;
  const receive = (event: Event) => {
    const url = (event as CustomEvent<string>).detail;
    const id = xVideoKey(url);
    if (id && (!key || id === key)) result = url;
  };
  element.addEventListener(responseVideo, receive);
  element.dispatchEvent(new CustomEvent(requestVideo, { detail: key ?? '' }));
  element.removeEventListener(responseVideo, receive);
  if (result) return result;
  if (sourceKey && sourceKey === key) return src;
  // 播放器可以将 currentSrc 切换到 blob，同时在 video 或 source 上保留直链。
  if ('poster' in media) {
    const sources = Array.from(media.querySelectorAll?.('source') ?? [], (child) => ({ url: child.src }));
    return highestMp4(key ?? '', [[{ url: media.src }, ...sources]]);
  }
}

type Variant = { url?: string; src?: string; bitrate?: number; content_type?: string };
type Video = { variants?: Variant[]; progressiveSrc?: string; downloadUrl?: string };
type Media = { video_info?: Video; media_url_https?: string; expanded_url?: string; type?: string };
export type Tweet = {
  __typename?: string;
  tweet?: Tweet;
  id_str?: string;
  rest_id?: string;
  extended_entities?: { media?: Media[] };
  entities?: { media?: Media[] };
  mediaDetails?: Media[];
  media_entities2?: Media[];
  legacy?: Tweet;
  retweeted_status?: Tweet;
  retweeted_status_result?: { result?: Tweet };
};
type Props = Video & Media & {
  source?: Video;
  video?: Video & Media;
  media?: Media;
  mediaEntity?: Media;
  mediaItems?: Media[];
  tweet?: Tweet;
};
type Fiber = { memoizedProps?: Props; alternate?: Fiber; return?: Fiber };

/** X 有时由播放器自行创建 video，React 节点在它的外层容器上。 */
function playerFiber(element: Element) {
  let node: Element | null = element;
  for (let i = 0; node && i < 6; i++, node = node.parentElement) {
    const name = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
    if (!name) continue;
    const data = node as unknown as Record<string, unknown>;
    const fiber = data[name] as Fiber;
    const current = data[name.replace('Fiber', 'Props')];
    return current && fiber?.alternate?.memoizedProps === current ? fiber.alternate : fiber;
  }
}

/** 只在所选视频中比较 MP4 码率。无 ID 时只接受指向同一媒体的一组规格。 */
export function highestMp4(key: string, groups: (Variant[] | undefined)[]) {
  let best: string | undefined;
  let mediaKey = key;
  let bitrate = -1;
  let pixels = 0;
  for (const variants of groups) {
    if (!Array.isArray(variants)) continue;
    for (const variant of variants) {
      const url = variant?.url ?? variant?.src;
      const id = xVideoKey(url);
      if (!url || !id || (key && id !== key) || (variant.content_type && variant.content_type !== 'video/mp4')) continue;
      if (mediaKey && mediaKey !== id) return;
      mediaKey = id;
      const size = /\/(\d+)x(\d+)\//.exec(url);
      const area = size ? Number(size[1]) * Number(size[2]) : 0;
      const rate = Number(variant.bitrate) || 0;
      if (rate > bitrate || (rate === bitrate && area > pixels)) {
        best = url;
        bitrate = rate;
        pixels = area;
      }
    }
  }
  return best;
}

/** 可见性包装和转发保留原帖归属，引用帖始终独立。 */
export function tweetContent(tweet: Tweet) {
  if (tweet.__typename === 'TweetWithVisibilityResults' && tweet.tweet) tweet = tweet.tweet;
  const legacy = tweet.legacy ?? tweet;
  let original = legacy.retweeted_status ?? legacy.retweeted_status_result?.result ?? tweet;
  if (original.__typename === 'TweetWithVisibilityResults' && original.tweet) original = original.tweet;
  const data = original.legacy ?? original;
  const media = data.extended_entities?.media ?? data.mediaDetails ?? original.mediaDetails ?? data.entities?.media;
  const carousel = original.media_entities2 ?? data.media_entities2;
  return {
    id: data.id_str ?? original.rest_id,
    media: Array.isArray(carousel) && carousel.length > (media?.length ?? 0) ? carousel : media,
  };
}

// 内层播放器有时只带帖号。仅向外寻找同一帖的完整媒体列表，不能穿过引用帖或转发边界。
export function* playerData(element: Element) {
  let fiber = playerFiber(element);
  let postId: string | undefined;
  for (let depth = 0; fiber && depth < 48; depth++, fiber = fiber.return) {
    const props = fiber.memoizedProps;
    if (!props) continue;
    const post = props.tweet && tweetContent(props.tweet);
    if (postId && post && post.id !== postId) return;
    yield { props, post };
    if (!post) continue;
    if (!post.id) return;
    postId = post.id;
  }
}

/** 仅在页面上下文读取当前播放器及所属帖子提供的视频规格。 */
export function playerMp4(element: Element, key: string) {
  const groups: (Variant[] | undefined)[] = [];
  let insidePost = false;
  for (const { props, post } of playerData(element)) {
    // 越过播放器所属的帖子后，未标明帖号的上层规格必须能独立匹配媒体 ID。
    if (!key && insidePost && !post) continue;
    if (post) insidePost = true;
    groups.push(props.video_info?.variants, props.video?.video_info?.variants, props.media?.video_info?.variants,
      props.mediaEntity?.video_info?.variants);
    // X 的播放器也可能只提供独立的 MP4 地址，当前播放地址仍是 blob 或 HLS。
    for (const source of [props, props.source, props.video]) {
      if (source?.variants) groups.push(source.variants);
      if (source?.progressiveSrc || source?.downloadUrl) groups.push([{ url: source.progressiveSrc }, { url: source.downloadUrl }]);
    }
    // 无封面时只用最近一层含 MP4 的播放器规格。仅有 HLS 的内层不能遮住上层的 MP4。
    if (!key && groups.some((variants) => Array.isArray(variants) && variants.some((v) => xVideoKey(v?.url ?? v?.src)))) break;
    if (key && Array.isArray(post?.media)) for (const item of post.media) groups.push(item?.video_info?.variants);
  }
  return highestMp4(key, groups);
}
