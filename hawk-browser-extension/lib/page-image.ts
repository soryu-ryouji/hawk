import { browser } from 'wxt/browser';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import { artworkFromUrl, artworkSite, sourcePage } from './originals';
import styles from './original-button.css?raw';

const site = artworkSite(location.hostname);

export function imageFromEvent(e: MouseEvent) {
  const path = e.composedPath();
  const img = path.find((el) => el instanceof HTMLImageElement);
  if (img) return img.currentSrc || img.src ? img : null;
  const link = path.find((el) => el instanceof HTMLAnchorElement);
  if (!link) return null;
  // X 有时用与图片同级的透明链接接管点击。多图帖只认指针所在那一格。
  const container = site === 'x' && /\/status\/\d+\/photo\/\d+/.test(link.pathname) ? link.parentElement : link;
  if (!container) return null;
  for (const image of container.querySelectorAll('img')) {
    const rect = image.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX >= rect.right || e.clientY < rect.top || e.clientY >= rect.bottom) continue;
    if (image.currentSrc || image.src) return image;
  }
  return null;
}

export function imageSource(image: HTMLImageElement, e?: MouseEvent) {
  const url = image.currentSrc || image.src;
  const link = image.closest('a') ?? (e?.target instanceof Element ? e.target.closest('a') : null);
  return { url, pageUrl: sourcePage(url, location.href, link?.href) };
}

/** 只响应当前悬停的作品，不扫描时间线、不改写网页图片，也不预取原图。 */
export function installOriginalButton(ctx: ContentScriptContext) {
  if (!site) return;
  let current: { host: HTMLElement; image: HTMLImageElement } | undefined;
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
    const image = imageFromEvent(e);
    if (image && image === current?.image) return;
    hide();
    if (!image || artworkFromUrl(image.currentSrc || image.src)?.site !== site) return;
    const rect = image.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    if (Math.min(rect.right, innerWidth) - left < 108 || Math.min(rect.bottom, innerHeight) - top < 54) return;

    const source = imageSource(image, e);
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = styles;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'hawk-original-save';
    button.popover = 'manual';
    button.textContent = '保存原图';
    button.title = '保存原图到 hawk 当前库的根目录';
    button.style.left = left + 8 + 'px';
    button.style.top = top + 8 + 'px';
    root.append(style, button);
    (image.closest('dialog:modal') ?? document.documentElement).append(host);
    current = { host, image };
    button.showPopover();
    button.addEventListener('click', async (event) => {
      if (!event.isTrusted || button.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      // 虚拟滚动可能回收卡片或在原位换图，不能把旧按钮投到新图片上。
      if (!image.isConnected || (image.currentSrc || image.src) !== source.url) return hide();
      button.disabled = true;
      button.textContent = '保存中…';
      try {
        const result = await browser.runtime.sendMessage({ type: 'hawk:save-image', ...source });
        if (result.error) throw new Error(result.error);
        button.textContent = '已保存';
        button.title = '原图已保存到 hawk';
      } catch (error) {
        button.disabled = false;
        button.textContent = '重试';
        button.title = error instanceof Error ? error.message : String(error);
      }
    });
  }, { capture: true });
}
