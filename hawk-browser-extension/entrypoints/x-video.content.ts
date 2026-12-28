import { playerMp4, requestVideo, responseVideo } from '../lib/x-video';

// 页面脚本不使用扩展权限，只把指定视频的 MP4 地址同步交回同一 DOM 元素。
export default defineContentScript({
  matches: ['https://*.x.com/*', 'https://*.twitter.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  allFrames: true,
  main() {
    document.addEventListener(requestVideo, (event) => {
      const element = event.target;
      if (!(element instanceof HTMLVideoElement || element instanceof HTMLImageElement)) return;
      if (!(event instanceof CustomEvent) || typeof event.detail !== 'string') return;
      const url = playerMp4(element, event.detail);
      if (url) element.dispatchEvent(new CustomEvent(responseVideo, { detail: url }));
    }, true);
  },
});
