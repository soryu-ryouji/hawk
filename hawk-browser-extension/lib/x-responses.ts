import { completePost, projectPost, type Post } from './x-post.ts';
import { tweetContent, xVideoKey, type Tweet } from './x-video.ts';

// 只处理 X 已加载的帖子和时间线。按操作名过滤，不读取请求头、参数、私信或账号接口。
const tweetQuery = /^\/(?:i\/api\/)?graphql\/[\w-]+\/(?:TweetDetail|TweetResultByRestId|TweetResultsByRestIds|HomeTimeline|HomeLatestTimeline|UserTweets|UserTweetsAndReplies|UserMedia|SearchTimeline|ListLatestTweetsTimeline|Bookmarks|Likes)$/;

export function isTweetResponse(url: string) {
  const parsed = URL.parse(url);
  return !!parsed && parsed.protocol === 'https:' && !parsed.port && !parsed.username && !parsed.password &&
    /^(?:(?:api|www|mobile)\.)?(?:x|twitter)\.com$/.test(parsed.hostname) && tweetQuery.test(parsed.pathname);
}

/** 索引限于当前页面。相邻帖、引用帖和转发的原帖分别按自身 ID 投影，不拼接媒体。 */
export function indexPosts(posts: Map<string, Post>, response: unknown) {
  const pending: unknown[] = [(response as { data?: unknown } | null)?.data];
  // XHR 的 JSON 对象也可能已经被页面处理过，不能假定仍是无环的 JSON 树。
  const seen = new WeakSet<object>();
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const tweet = node as Tweet;
    for (const child of Object.values(node)) {
      if (child && typeof child === 'object') pending.push(child);
    }
    if (!tweet.rest_id || (!tweet.legacy && !Array.isArray(tweet.media_entities2))) continue;
    if (tweet.legacy?.id_str && tweet.legacy.id_str !== tweet.rest_id) continue;
    const content = tweetContent(tweet);
    if (typeof content.id !== 'string' || !/^\d+$/.test(content.id)) continue;
    const media = projectPost(content);
    if (!media || (media.items.length === 1 && media.items[0]!.poster === undefined)) continue;
    const post = completePost(media, posts.get(content.id))!;
    posts.delete(content.id);
    posts.set(content.id, post);
    if (posts.size > 128) posts.delete(posts.keys().next().value!);
  }
}

export function indexedMp4(posts: ReadonlyMap<string, Post>, key: string) {
  if (!key) return;
  for (const post of posts.values()) {
    const item = post.items.find((entry) => entry.poster !== undefined && xVideoKey(entry.url) === key);
    if (item) return item.url;
  }
}

/** 页面依旧直接拿到原始响应，扩展不发起请求，也不把响应体传给后台。 */
export function observeTweetResponses() {
  const posts = new Map<string, Post>();
  const fetch = window.fetch;
  window.fetch = function (...args) {
    const request = fetch.apply(this, args);
    void request.then((response) => {
      if (response.ok && isTweetResponse(response.url)) {
        return response.clone().json().then((body) => indexPosts(posts, body));
      }
    }).catch(() => { /* 忽略请求失败、中止及非 JSON 响应。 */ });
    return request;
  };

  function read(this: XMLHttpRequest) {
    if (this.status !== 200 || !isTweetResponse(this.responseURL)) return;
    try {
      if (this.responseType === 'json') indexPosts(posts, this.response);
      if (!this.responseType || this.responseType === 'text') indexPosts(posts, JSON.parse(this.responseText));
    } catch { /* 空响应或无效的页面数据不影响播放器。 */ }
  }
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('loadend', read, { once: true });
    return send.apply(this, args);
  };
  return posts;
}
