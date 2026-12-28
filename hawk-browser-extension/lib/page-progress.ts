import { browser } from 'wxt/browser';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import { showBatchProgress } from './collect';
import { PAGE_PROGRESS } from './save-progress';
import { progressCard, trackProgress } from './progress-view';
import styles from './progress-view.css?raw';

let stack: HTMLDivElement | undefined;

function showCard(card: HTMLElement) {
  if (!stack?.isConnected) {
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = styles + `
      :host { all: initial; }
      .stack {
        position: fixed;
        inset: auto 16px 16px auto;
        width: min(300px, calc(100vw - 32px));
        display: grid;
        gap: 8px;
        margin: 0;
        padding: 0;
        border: 0;
        background: none;
        pointer-events: none;
        overflow: visible;
      }
      .hawk-progress {
        grid-template-columns: minmax(0, 1fr) auto 20px;
        box-shadow: 0 8px 26px #0004;
      }
      .hawk-progress strong::before { content: "hawk"; color: #a8c6ff; margin-right: 10px; }
      .hawk-progress[data-stage="paused"]::after {
        content: "在 hawk 扩展中点“继续”";
        grid-column: 1 / -1;
        color: #b0b9ca;
        font-size: 12px;
      }
      .hawk-progress button {
        grid-area: 1 / 3;
        color: #afb9cd;
        background: none;
        border: 0;
        padding: 0;
        font: 18px/20px system-ui;
        pointer-events: auto;
        cursor: pointer;
      }
      .hawk-progress button:hover { color: white; }
    `;
    stack = document.createElement('div');
    stack.className = 'stack';
    stack.popover = 'manual';
    root.append(style, stack);
    document.documentElement.append(host);
    stack.showPopover();
  }
  stack.append(card);
}

function clearStack() {
  if (stack) (stack.getRootNode() as ShadowRoot).host.remove();
  stack = undefined;
}

// 每个任务只连接发起保存的文档。页面离开或手动收起后，后台继续保存。
function watch(port: Browser.runtime.Port) {
  if (port.name !== PAGE_PROGRESS) return;
  let view: ReturnType<typeof progressCard> | undefined;
  let timer: number | undefined;
  let finished = false;
  function hide() {
    window.clearTimeout(timer);
    view?.card.remove();
    if (stack && !stack.childElementCount) clearStack();
  }
  const progress = trackProgress((task) => {
    if (task.batchItem !== undefined) return showBatchProgress(task.batchItem, task);
    if (finished) window.clearTimeout(timer);
    finished = task.stage === 'done' || task.stage === 'error' || task.stage === 'cancelled';
    if (!view) {
      view = progressCard();
      const close = document.createElement('button');
      close.textContent = '×';
      close.setAttribute('aria-label', '隐藏保存进度');
      close.onclick = () => { progress.stop(); hide(); port.disconnect(); };
      view.card.append(close);
      const { card } = view;
      // 快速保存沿用系统通知，避免网页上闪过进度条。
      timer = window.setTimeout(() => showCard(card), 250);
    }
    view.update(task);
    if (finished) {
      window.clearTimeout(timer);
      if (!view.card.isConnected) {
        if (task.stage === 'done') return;
        showCard(view.card);
      }
      timer = window.setTimeout(hide, task.stage === 'error' ? 5000 : 1600);
    }
  });
  port.onMessage.addListener(progress.update);
  port.onDisconnect.addListener(() => {
    progress.stop();
    if (!finished) hide();
  });
}

export function installProgress(ctx: ContentScriptContext) {
  browser.runtime.onConnect.addListener(watch);
  ctx.onInvalidated(() => {
    browser.runtime.onConnect.removeListener(watch);
    clearStack();
  });
}
