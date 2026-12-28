import { browser } from 'wxt/browser';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import { artworkFromUrl, artworkSite } from './originals';
import { mediaSource, pixivPageId, type MediaSource } from './media';
import { xVideoPosterKey, xVideoSource } from './x-video';
import styles from './save-button.css?raw';

const site = artworkSite(location.hostname);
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
    const article = element.closest('article,[data-testid="tweet"]');
    link ??= article?.querySelector('time')?.closest('a') ?? article?.querySelector<HTMLAnchorElement>('a[href*="/status/"]') ?? null;
    return mediaSource(xVideoSource(element) ?? url, location.href, link?.href, video ? element.poster : url);
  }
  if (!url && !video) return null;
  return mediaSource(url, location.href, link?.href, video ? element.poster : undefined);
}

export function pageMedia() {
  return document.querySelectorAll<MediaElement>(site === 'pixiv' ? 'img,video,main canvas,figure canvas' : site === 'x' ? 'img,video' : 'img');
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
      const latest = element.isConnected && pageSource(element, e);
      if (!latest || latest.kind !== source.kind || latest.pageUrl !== source.pageUrl) return hide();
      if ('poster' in latest && 'poster' in source && source.poster) {
        if (latest.poster !== source.poster) return hide();
      } else if (latest.url !== source.url) return hide();
      button.disabled = true;
      button.textContent = '保存中';
      try {
        const result = await browser.runtime.sendMessage({ type: 'hawk:save-media', source: latest });
        if (result.error) throw new Error(result.error);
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
