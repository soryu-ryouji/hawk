function secureUrl(value?: string) {
  if (!value || typeof value !== 'string') return;
  const url = URL.parse(value);
  if (url?.protocol === 'https:' && !url.username && !url.password && !url.port) return url;
}

/** 帖子中的媒体序号从 1 开始，包括与视频混排的照片。 */
export function xVideoPost(postUrl: string) {
  const url = secureUrl(postUrl);
  if (!url || !/^(?:(?:www|mobile)\.)?(?:twitter|x)\.com$/.test(url.hostname)) return;
  const match = /^\/(?:\w+|i\/web)\/status\/(\d+)(?:\/video\/([1-4]))?\/?$/.exec(url.pathname);
  if (match) return { id: match[1]!, index: match[2] ? Number(match[2]) : undefined };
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

function mp4Key(src?: string) {
  const url = secureUrl(src);
  if (url?.hostname !== 'video.twimg.com') return;
  const gif = /^\/tweet_video\/([\w-]+)\.mp4$/.exec(url.pathname);
  if (gif) return 'tweet_video:' + gif[1];
  const video = /^\/(ext_tw_video|amplify_video)\/(\d+)\/(?:pu\/)?vid\/.+\.mp4$/.exec(url.pathname);
  if (video) return video[1] + ':' + video[2];
}

function gifUrl(key: string) {
  return 'https://video.twimg.com/tweet_video/' + key.slice('tweet_video:'.length) + '.mp4';
}

/** 后台独立校验页面给出的地址。X 的 GIF 有稳定的 MP4 地址，视频则须匹配所选封面的媒体 ID。 */
export async function resolveXVideo(postUrl: string, poster?: string, src?: string): Promise<string> {
  const key = xVideoPosterKey(poster);
  if (key?.startsWith('tweet_video:')) return gifUrl(key);
  const sourceKey = mp4Key(src);
  if (src && sourceKey && (!poster || key === sourceKey)) return src;
  throw new Error(xVideoPost(postUrl)
    ? '未找到所选 X 视频的 MP4 地址，请播放后重试'
    : '未找到 X 视频的 MP4 地址，请打开帖子播放后重试');
}

export const requestVideo = 'hawk:x-video-request';
export const responseVideo = 'hawk:x-video-response';

/** 只在目标元素上同步询问一次。页面事件不能触发下载，返回值须与所选媒体匹配。 */
export function xVideoSource(element: Element): string | undefined {
  const media = element as HTMLVideoElement | HTMLImageElement;
  const src = media.currentSrc || media.src;
  const poster = 'poster' in media ? media.poster : src;
  const sourceKey = mp4Key(src);
  const key = poster ? xVideoPosterKey(poster) : sourceKey;
  if (poster && !key) return;
  if (key?.startsWith('tweet_video:')) return gifUrl(key);
  let result: string | undefined;
  const receive = (event: Event) => {
    const url = (event as CustomEvent<string>).detail;
    const id = mp4Key(url);
    if (id && (!key || id === key)) result = url;
  };
  element.addEventListener(responseVideo, receive);
  element.dispatchEvent(new CustomEvent(requestVideo, { detail: key ?? '' }));
  element.removeEventListener(responseVideo, receive);
  return result ?? (sourceKey && sourceKey === key ? src : undefined);
}

type Variant = { url?: string; src?: string; bitrate?: number; content_type?: string };
type Video = { variants?: Variant[] };
type Media = { video_info?: Video };
type Tweet = { extended_entities?: { media?: Media[] }; legacy?: Tweet; retweeted_status?: Tweet };
type Props = Video & Media & { source?: Video; video?: Video; media?: Media; tweet?: Tweet };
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

/** 仅在页面上下文读取当前播放器及所属帖子提供的视频规格，不读取其他帖子或网络请求。 */
export function playerMp4(element: Element, key: string) {
  let best: string | undefined;
  let mediaKey = key;
  let ambiguous = false;
  let bitrate = -1;
  let pixels = 0;
  function consider(variants?: Variant[]) {
    if (!Array.isArray(variants)) return;
    for (const variant of variants) {
      const url = variant?.url ?? variant?.src;
      const id = mp4Key(url);
      if (!url || !id || (key && id !== key) || (variant.content_type && variant.content_type !== 'video/mp4')) continue;
      if (mediaKey && mediaKey !== id) ambiguous = true;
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

  let fiber = playerFiber(element);
  for (let depth = 0; fiber && depth < 48; depth++, fiber = fiber.return) {
    const props = fiber.memoizedProps;
    if (!props) continue;
    consider(props.source?.variants);
    consider(props.variants);
    consider(props.video?.variants);
    consider(props.video_info?.variants);
    consider(props.media?.video_info?.variants);
    // 无封面且只有 blob 地址时，只接受播放器自身明确指向同一媒体的一组规格。
    if (!key) {
      if (best || props.tweet) return ambiguous ? undefined : best;
      continue;
    }
    const tweet = props.tweet?.retweeted_status ?? props.tweet;
    const media = (tweet?.legacy ?? tweet)?.extended_entities?.media;
    if (Array.isArray(media)) for (const item of media) consider(item?.video_info?.variants);
    if (tweet) break;
  }
  return best;
}
