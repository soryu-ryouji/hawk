import { playerMp4, requestVideo, responseVideo } from '../lib/x-video';
import { componentPost, requestPost, responsePost } from '../lib/x-post';
import { indexedMp4, observeTweetResponses } from '../lib/x-responses';
import { artworkSite } from '../lib/originals';

// 页面脚本不使用扩展权限，只把目标媒体或所属帖子的媒体地址同步交回同一 DOM 元素。
export default defineContentScript({
  matches: ['https://*.x.com/*', 'https://*.twitter.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  allFrames: true,
  main() {
    if (artworkSite(location.hostname) !== 'x') return;
    const posts = observeTweetResponses();
    document.addEventListener(requestPost, (event) => {
      const element = event.target;
      if (!(element instanceof HTMLVideoElement || element instanceof HTMLImageElement)) return;
      const id = event instanceof CustomEvent && typeof event.detail === 'string' ? event.detail : undefined;
      const post = componentPost(element, posts, id);
      if (post) element.dispatchEvent(new CustomEvent(responsePost, { detail: JSON.stringify(post) }));
    }, true);
    document.addEventListener(requestVideo, (event) => {
      const element = event.target;
      if (!(element instanceof HTMLVideoElement || element instanceof HTMLImageElement)) return;
      if (!(event instanceof CustomEvent) || typeof event.detail !== 'string') return;
      const url = indexedMp4(posts, event.detail) ?? playerMp4(element, event.detail);
      if (url) element.dispatchEvent(new CustomEvent(responseVideo, { detail: url }));
    }, true);
  },
});
