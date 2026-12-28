import { browser } from 'wxt/browser';
import { openFolderPicker } from './folder-picker';
import { findFolder, type FolderView } from './folders';
import { artworkFromUrl } from './originals';
import { imageSource } from './page-image';
import styles from './collect.css?raw';

let activeDialog: HTMLDialogElement | undefined;

// 仅在用户主动打开时枚举当前页面已加载的图，不读取其他标签页或跨域 iframe。
export function collectPage(targetId: string) {
  if (activeDialog?.isConnected && activeDialog.open) return;
  const sources = new Map<string, { image: HTMLImageElement; original: boolean }>();
  for (const image of document.images) {
    const url = image.currentSrc || image.src;
    if (!image.naturalWidth || !/^(https?:\/\/|data:image\/)/i.test(url)) continue;
    const art = artworkFromUrl(url);
    const key = art?.site === 'pixiv' ? 'pixiv:' + art.id + ':' + art.page : art ? 'x:' + art.id : url;
    const existing = sources.get(key);
    if (!existing || existing.image.naturalWidth < image.naturalWidth) sources.set(key, { image, original: !!art });
  }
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
      <span class="count" aria-live="polite"></span>
    </div>
    <div class="images"></div>
    <p role="status"></p>
    <footer><button class="destination" type="button" aria-label="选择保存位置" disabled><span class="destination-name">选择保存位置</span><span aria-hidden="true">▾</span></button><button class="save" disabled>保存</button></footer>`;
  const status = dialog.querySelector('p')!;
  const destination = dialog.querySelector<HTMLButtonElement>('.destination')!;
  const destinationName = dialog.querySelector<HTMLElement>('.destination-name')!;
  const count = dialog.querySelector<HTMLElement>('.count')!;
  const all = dialog.querySelector<HTMLButtonElement>('.all')!;
  const save = dialog.querySelector<HTMLButtonElement>('.save')!;
  const large = dialog.querySelector<HTMLInputElement>('.large')!;
  const grid = dialog.querySelector<HTMLElement>('.images')!;
  let folderData: FolderView | null = null;
  let folderPath = '';
  let choosingFolder = false;
  let folderPickerAbort: AbortController | null = null;
  const entries = Array.from(sources.values(), ({ image, original }) => {
    const { url, pageUrl } = imageSource(image);
    const button = document.createElement('button');
    const preview = document.createElement('img');
    preview.loading = 'lazy';
    preview.referrerPolicy = 'no-referrer';
    preview.src = url;
    preview.alt = image.alt;
    button.append(preview, original ? '原图' : image.naturalWidth + ' × ' + image.naturalHeight);
    button.setAttribute('aria-pressed', 'false');
    button.onclick = () => {
      button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
      refresh();
    };
    grid.append(button);
    return {
      url,
      pageUrl,
      original,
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
    const selection = selected();
    const n = selection.length;
    all.textContent = n === total && n ? '取消全选' : '全选';
    all.disabled = total === 0;
    count.textContent = '已选 ' + n + ' / ' + total;
    save.textContent = n && selection.every((item) => item.original) ? '保存原图' : '保存';
    save.disabled = !n || destination.disabled;
  }
  function updateDestination() {
    const folder = folderData && folderPath ? findFolder(folderData.folders, folderPath) : undefined;
    destinationName.textContent = folder?.name ?? '根目录';
    destination.title = folder?.path ?? `${folderData?.targetLabel ?? ''} · 根目录`;
    destination.setAttribute('aria-label', `保存位置：${folder?.name ?? '根目录'}`);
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
    folderPickerAbort?.abort();
    if (activeDialog === dialog) activeDialog = undefined;
    host.remove();
  };
  document.documentElement.append(host);
  dialog.showModal();
  activeDialog = dialog;
  if (!entries.length) {
    dialog.classList.add('empty');
    status.textContent = '本页暂无可收集的图片';
    return;
  }
  refresh();
  status.textContent = '正在读取素材库…';
  void browser.runtime
    .sendMessage({ type: 'hawk:get-folders' })
    .then((data: FolderView) => {
      if (data.key !== targetId) throw new Error('素材库已切换，请重新打开收集面板。');
      folderData = data;
      folderPath = '';
      updateDestination();
      destination.disabled = false;
      status.textContent = '保存到 ' + data.targetLabel;
      refresh();
    })
    .catch((error: unknown) => {
      status.textContent = String(error);
    });

  destination.onclick = async (event) => {
    if (!event.isTrusted || destination.disabled || !folderData || choosingFolder) return;
    choosingFolder = true;
    const abort = new AbortController();
    folderPickerAbort = abort;
    try {
      const choice = await openFolderPicker(folderData, folderPath, abort.signal);
      if (!choice) return;
      if (choice.kind === 'folder') {
        folderPath = choice.path;
      } else {
        destination.disabled = true;
        refresh();
        status.textContent = `正在创建文件夹“${choice.name}”…`;
        await browser.runtime.sendMessage({ type: 'hawk:create-folder', value: choice.name, targetId });
        const refreshed = (await browser.runtime.sendMessage({ type: 'hawk:get-folders' })) as FolderView;
        if (refreshed.key !== targetId) throw new Error('素材库已切换，请重新选择保存位置。');
        folderData = refreshed;
        folderPath = choice.name;
        status.textContent = `已创建文件夹“${choice.name}”`;
      }
      updateDestination();
    } catch (error) {
      status.textContent = `选择文件夹失败：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      if (folderPickerAbort === abort) folderPickerAbort = null;
      choosingFolder = false;
      destination.disabled = !folderData;
      refresh();
    }
  };

  save.onclick = async (event) => {
    if (!event.isTrusted || save.disabled) return;
    const queue = selected();
    const total = queue.length;
    const selectedPath = folderPath;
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
            pageUrl: entry.pageUrl,
            folderPath: selectedPath,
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
