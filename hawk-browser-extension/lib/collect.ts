import { browser } from 'wxt/browser';
import type { FolderNode } from './api';
import styles from './collect.css?raw';

export interface FolderView {
  key: string;
  targetLabel: string;
  folders: FolderNode;
}

export function* foldersInTree(root: FolderNode): Generator<FolderNode> {
  for (const child of root.children) {
    yield child;
    yield* foldersInTree(child);
  }
}

let activeDialog: HTMLDialogElement | undefined;

// 仅在用户主动打开时枚举当前页面已加载的图，不读取其他标签页或跨域 iframe。
export function collectPage(targetId: string) {
  if (activeDialog?.isConnected && activeDialog.open) return;
  const sources = new Map<string, HTMLImageElement>();
  for (const image of document.images) {
    const url = image.currentSrc || image.src;
    if (image.naturalWidth && /^(https?:\/\/|data:image\/)/i.test(url)) sources.set(url, image);
  }
  const pageUrl = location.href;
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  const dialog = document.createElement('dialog');
  const style = document.createElement('style');
  style.textContent = styles;
  shadow.append(style, dialog);
  dialog.innerHTML = `
    <header><strong>收集本页图片</strong><button class="close" aria-label="关闭">×</button></header>
    <div class="toolbar"><button class="all">全选</button>
      <label><input type="checkbox" class="large" /> 短边至少 200 px</label>
      <span class="count"></span>
    </div>
    <div class="images"></div>
    <p role="status"></p>
    <footer><select aria-label="保存位置" disabled></select><button class="save" disabled>保存</button></footer>`;
  const status = dialog.querySelector('p')!;
  const destination = dialog.querySelector('select')!;
  const count = dialog.querySelector<HTMLElement>('.count')!;
  const all = dialog.querySelector<HTMLButtonElement>('.all')!;
  const save = dialog.querySelector<HTMLButtonElement>('.save')!;
  const large = dialog.querySelector<HTMLInputElement>('.large')!;
  const grid = dialog.querySelector<HTMLElement>('.images')!;
  const entries = Array.from(sources, ([url, image]) => {
    const button = document.createElement('button');
    const preview = document.createElement('img');
    preview.loading = 'lazy';
    preview.referrerPolicy = 'no-referrer';
    preview.src = url;
    preview.alt = image.alt;
    button.append(preview, image.naturalWidth + ' × ' + image.naturalHeight);
    button.setAttribute('aria-pressed', 'false');
    button.onclick = () => {
      button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
      refresh();
    };
    grid.append(button);
    return {
      url,
      button,
      short: Math.min(image.naturalWidth, image.naturalHeight),
    };
  });
  function visible() {
    return entries.filter(({ button }) => !button.hidden && !button.disabled);
  }
  function selected() {
    return visible().filter(({ button }) => button.getAttribute('aria-pressed') === 'true');
  }
  function refresh() {
    const total = visible().length;
    const n = selected().length;
    all.textContent = n === total && n ? '取消全选' : '全选';
    all.disabled = total === 0;
    count.textContent = '已选 ' + n + ' / ' + total;
    save.disabled = !n || destination.disabled;
    save.textContent = n ? '保存 ' + n + ' 张' : '保存';
  }
  all.onclick = () => {
    const items = visible();
    const checked = selected().length !== items.length;
    for (const { button } of items) button.setAttribute('aria-pressed', String(checked));
    refresh();
  };
  large.onchange = () => {
    for (const { button, short } of entries) button.hidden = large.checked && short < 200;
    refresh();
  };
  dialog.querySelector('button')!.onclick = () => dialog.close();
  dialog.onclose = () => {
    if (activeDialog === dialog) activeDialog = undefined;
    host.remove();
  };
  document.documentElement.append(host);
  dialog.showModal();
  activeDialog = dialog;
  refresh();
  if (!entries.length) {
    status.textContent = '本页没有已加载的可收集图片。请滚动页面加载图片后重试。';
    return;
  }
  status.textContent = '正在读取素材库…';
  void browser.runtime
    .sendMessage({ type: 'hawk:get-folders' })
    .then((data: FolderView) => {
      if (data.key !== targetId) throw new Error('素材库已切换，请重新打开收集面板。');
      destination.add(new Option(data.targetLabel + ' · 根目录', ''));
      for (const folder of foldersInTree(data.folders)) destination.add(new Option(folder.path, folder.path));
      destination.disabled = false;
      status.textContent = '保存到 ' + data.targetLabel;
      refresh();
    })
    .catch((error: unknown) => {
      status.textContent = String(error);
    });

  save.onclick = async (event) => {
    if (!event.isTrusted || save.disabled) return;
    const queue = selected();
    const total = queue.length;
    const folderPath = destination.value;
    grid.inert = true;
    all.disabled = large.disabled = save.disabled = destination.disabled = true;
    let done = 0;
    let failed = 0;
    let lastError = '';
    status.textContent = '正在保存 0 / ' + total;
    // 小批并发，关闭面板后不再派发新任务。成功项退出选择，失败项可直接重试。
    async function worker() {
      while (dialog.open) {
        const entry = queue.shift();
        if (!entry) return;
        try {
          const result = (await browser.runtime.sendMessage({
            type: 'hawk:save-image',
            url: entry.url,
            pageUrl,
            folderPath,
            targetId,
            silent: true,
          })) as {
            error?: string;
          };
          if (result.error) throw new Error(result.error);
          entry.button.disabled = true;
          entry.button.setAttribute('aria-pressed', 'false');
        } catch (e) {
          failed++;
          lastError = e instanceof Error ? e.message : String(e);
          entry.button.title = lastError;
        }
        status.textContent = '正在保存 ' + ++done + ' / ' + total;
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    status.textContent = '已保存 ' + (done - failed) + ' 张' + (failed ? '，' + failed + ' 张失败 · ' + lastError : '');
    grid.inert = false;
    destination.disabled = large.disabled = false;
    refresh();
  };
}
