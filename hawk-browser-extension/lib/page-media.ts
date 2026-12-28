import { browser } from 'wxt/browser';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import { artworkFromUrl, artworkSite } from './originals';
import { mediaSource, pixivPageId, type MediaSource } from './media';
import { xVideoKey, xVideoPost, xVideoPosterKey, xVideoSource } from './x-video';
import { linkedVideo } from './x-post';
import styles from './save-button.css?raw';

// WXT 在构建时也会加载入口依赖，此时还没有页面上下文。
const site = artworkSite(globalThis.location?.hostname ?? '');
const playerSelector = '[data-testid="videoPlayer"],[data-testid="videoComponent"],figure';
const xPlayerSelector = `${playerSelector},[data-testid="tweetPhoto"],:has(> video)`;
export const xPostSelector = 'article,[data-testid="tweet"],[data-testid="quoteTweet"],div[role="link"]:has(time)';

export type MediaElement = HTMLImageElement | HTMLVideoElement | HTMLCanvasElement;

function containsPoint(element: Element, e: MouseEvent) {
  const rect = element.getBoundingClientRect();
  return e.clientX >= rect.left && e.clientX < rect.right && e.clientY >= rect.top && e.clientY < rect.bottom;
}

function playerMedia(target: Element, e: MouseEvent) {
  if (target instanceof HTMLVideoElement) return containsPoint(target, e) ? target : undefined;
  if (site === 'x' && target.closest('[data-testid="tweetText"],input,textarea,[contenteditable="true"]')) return;
  // X 可以把接收鼠标的图层放在播放器外。按坐标查找时只看当前帖，排除引用帖。
  const post = site === 'x' ? target.closest(xPostSelector) : null;
  const container = site === 'x'
    ? post ?? target.closest(xPlayerSelector) ?? target.closest('[data-press-control],a[href*="/video/"]')?.parentElement
    : target.closest(playerSelector);
  if (!container) return;
  const hit = (node: Element) => containsPoint(node, e) && (!post || node.closest(xPostSelector) === post);
  for (const video of container.querySelectorAll('video')) {
    if (hit(video)) return video;
  }
  if (site !== 'x') return;
  for (const image of container.querySelectorAll<HTMLImageElement>('img[src*="_thumb/"]')) {
    if (hit(image) && xVideoPosterKey(image.currentSrc || image.src)) return image;
  }
}

function isPlayerControl(target: Element, media: HTMLVideoElement | HTMLImageElement, e: MouseEvent) {
  if (target.closest('input,[role="slider"]')) return true;
  const rect = media.getBoundingClientRect();
  if (media instanceof HTMLVideoElement && media.controls && e.clientY > rect.bottom - 42) return true;
  const button = target.closest(site === 'x' ? 'button,[role="button"]' : 'button');
  if (!button) return false;
  // X 的透明播放按钮覆盖主要画面，有时会留出底部控制栏。小按钮仍交给播放器。
  const bounds = button.getBoundingClientRect();
  return site !== 'x' || bounds.width < rect.width / 2 || bounds.height < rect.height / 2;
}

export function mediaFromEvent(e: MouseEvent): MediaElement | null {
  const path = e.composedPath();
  const target = path[0];
  if (site && target instanceof Element) {
    const media = playerMedia(target, e);
    if (media) {
      if ((e.type === 'pointerdown' || e.type === 'dragstart') && isPlayerControl(target, media, e)) return null;
      return media;
    }
    if (site === 'pixiv' && pixivPageId(location.href)) {
      const canvas = target instanceof HTMLCanvasElement ? target : target.closest(playerSelector)?.querySelector('canvas');
      if (canvas && canvas.closest('main,figure') && containsPoint(canvas, e)) return canvas;
    }
  }
  const img = path.find((el) => el instanceof HTMLImageElement);
  if (img) return img.currentSrc || img.src ? img : null;
  const link = path.find((el) => el instanceof HTMLAnchorElement);
  if (!link) return null;
  // X 有时用与图片同级的透明链接接管点击。多图帖只认指针所在那一格。
  const container = site === 'x' && /\/status\/\d+\/photo\/\d+/.test(link.pathname) ? link.parentElement : link;
  if (!container) return null;
  for (const image of container.querySelectorAll('img')) {
    if (!containsPoint(image, e)) continue;
    if (image.currentSrc || image.src) return image;
  }
  return null;
}

export function pageSource(element: MediaElement, e?: MouseEvent): MediaSource | null {
  if (element instanceof HTMLCanvasElement) {
    const id = pixivPageId(location.href);
    if (!id || !element.closest('main,figure')) return null;
    const pageUrl = 'https://www.pixiv.net/artworks/' + id;
    return { kind: 'ugoira', id, url: pageUrl, pageUrl };
  }
  const video = element instanceof HTMLVideoElement;
  if (video && !site) return null;
  const url = element.currentSrc || element.src;
  let link = element.closest('a') ?? (e?.target instanceof Element ? e.target.closest('a') : null);
  if (site === 'x' && (video || xVideoPosterKey(url))) {
    const article = element.closest(xPostSelector);
    const explicit = xVideoPost(link?.href ?? '')?.index ? link?.href : undefined;
    const time = Array.from(article?.querySelectorAll('time') ?? []).find((node) => node.closest(xPostSelector) === article);
    const permalink = xVideoPost(link?.href ?? '') ? link : time?.closest('a');
    link = permalink ?? article?.querySelector<HTMLAnchorElement>('a[href*="/status/"]') ?? null;
    const mp4 = xVideoSource(element);
    if (video && !mp4) {
      const dialog = element.closest('[role="dialog"],dialog');
      const owner = article ?? dialog ?? document;
      const ambiguous = !explicit && Array.from(owner.querySelectorAll('video')).some((other) =>
        other !== element && other.closest(xPostSelector) === article && other.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
      if (!ambiguous) {
        const post = xVideoPost(permalink?.href ?? '');
        const detail = xVideoPost(location.href);
        const page = explicit ?? (detail?.index && (!post || detail.id === post.id) ? location.href : permalink?.href ?? location.href);
        const selected = linkedVideo(element, page, !!post || (!article && !!detail?.index));
        if (selected) return selected;
      }
    }
    // 自定义封面、blob 和占位图没有可核对的媒体 ID，不能把它们作为视频封面交给后台。
    const poster = video ? (xVideoPosterKey(element.poster) ? element.poster : '') : url;
    return mediaSource(mp4 ?? url, location.href, link?.href, poster);
  }
  if (!url && !video) return null;
  return mediaSource(url, location.href, link?.href, video ? element.poster : undefined);
}

export function pageMedia() {
  return document.querySelectorAll<MediaElement>(site === 'pixiv' ? 'img,video,main canvas,figure canvas' : site === 'x' ? 'img,video' : 'img');
}

// 悬停、按下和提交之间播放器可能才拿到 MP4。只接受同一媒体更新的地址。
export function currentSource(element: MediaElement, source: MediaSource, event?: MouseEvent) {
  if (!element.isConnected) return;
  const latest = pageSource(element, event);
  if (!latest || latest.kind !== source.kind) return;
  if (latest.kind === 'x-video' && source.kind === 'x-video' && xVideoKey(latest.url)) {
    const previous = xVideoPost(source.pageUrl);
    const next = xVideoPost(latest.pageUrl);
    if (previous && next && (previous.id !== next.id || (previous.index && next.index && previous.index !== next.index))) return;
    const expected = xVideoPosterKey(source.poster) ?? xVideoKey(source.url);
    if (expected) return xVideoKey(latest.url) === expected ? { ...latest, pageUrl: source.pageUrl } : undefined;
    if (!(element instanceof HTMLVideoElement) || !source.url || (element.currentSrc || element.src) !== source.url) return;
    if (previous && next?.id === previous.id && (!previous.index || previous.index === next.index)) return latest;
  }
  if (latest.pageUrl !== source.pageUrl) return;
  if ('poster' in latest && 'poster' in source && source.poster) return latest.poster === source.poster ? latest : undefined;
  return latest.url === source.url ? latest : undefined;
}

/** 只响应当前悬停的作品，不扫描时间线，也不预取媒体。 */
export function installSaveButton(ctx: ContentScriptContext) {
  if (!site) return;
  let current: { host: HTMLElement; element: MediaElement } | undefined;
  function hide() {
    current?.host.remove();
    current = undefined;
  }
  ctx.onInvalidated(hide);
  ctx.addEventListener(window, 'scroll', hide, { capture: true });
  ctx.addEventListener(window, 'resize', hide);
  ctx.addEventListener(window, 'blur', hide);
  ctx.addEventListener(window, 'pointerdown', (e) => {
    if (e.target !== current?.host) hide();
  }, { capture: true });
  ctx.addEventListener(window, 'pointerout', (e) => {
    if (!e.relatedTarget) hide();
  }, { capture: true });
  ctx.addEventListener(window, 'pointerover', (e) => {
    if (!e.isTrusted || e.buttons || e.pointerType !== 'mouse' || e.target === current?.host) return;
    const element = mediaFromEvent(e);
    if (element && element === current?.element) return;
    hide();
    if (!element) return;
    const source = pageSource(element, e);
    if (!source || (source.kind === 'image' && artworkFromUrl(source.url)?.site !== site)) return;
    const rect = element.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    if (Math.min(rect.right, innerWidth) - left < 96 || Math.min(rect.bottom, innerHeight) - top < 54) return;

    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = styles;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'hawk-save';
    button.popover = 'manual';
    button.textContent = '保存';
    button.title = '保存到 hawk 当前库的根目录';
    button.style.left = left + 8 + 'px';
    button.style.top = top + 8 + 'px';
    root.append(style, button);
    (element.closest('dialog:modal') ?? document.documentElement).append(host);
    current = { host, element };
    button.showPopover();
    button.addEventListener('click', async (event) => {
      if (!event.isTrusted || button.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      // 虚拟滚动可能回收卡片或在原位换图，不能把旧按钮投到新图片上。
      const latest = currentSource(element, source, e);
      if (!latest) return hide();
      button.disabled = true;
      button.textContent = '保存中';
      try {
        const result = await browser.runtime.sendMessage({ type: 'hawk:save-media', source: latest });
        if (!result) throw new Error('扩展后台连接已断开，请重试。');
        if (result.error) throw new Error(result.error);
        if (result.cancelled) {
          button.disabled = false;
          button.textContent = '保存';
          button.title = '保存到 hawk 当前库的根目录';
          return;
        }
        button.textContent = '已保存';
        button.title = '已保存到 hawk';
      } catch (error) {
        button.disabled = false;
        button.textContent = '重试';
        button.title = error instanceof Error ? error.message : String(error);
      }
    });
  }, { capture: true });
}
