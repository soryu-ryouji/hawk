import { browser } from 'wxt/browser';
import { openFolderPicker } from './folder-picker';
import { findFolder, type FolderView } from './folders';
import { artworkFromUrl } from './originals';
import { pageMedia, pageSource, type MediaElement } from './page-media';
import { xVideoPosterKey } from './x-video';
import styles from './collect.css?raw';
import { describeProgress, type SaveProgress } from './save-progress';

let activeDialog: HTMLDialogElement | undefined;
let nextBatchItem = 0;

export function showBatchProgress(id: number, task: SaveProgress) {
  const label = activeDialog?.querySelector<HTMLElement>(`[data-batch="${id}"]`);
  if (!label) return;
  const { title, detail, percent } = describeProgress(task);
  label.dataset.stage = task.stage;
  label.textContent = title + (percent === undefined ? '' : ' ' + percent + '%');
  if (detail) label.append(document.createElement('br'), detail);
  if (task.stage === 'paused') label.append(document.createElement('br'), '在 hawk 扩展中继续');
}

function candidate(element: MediaElement) {
  const source = pageSource(element);
  if (!source) return;
  const { url } = source;
  if (source.kind === 'ugoira') {
    return { source, key: 'ugoira:' + source.id, caption: 'Pixiv · 动图', small: false, rank: element instanceof HTMLImageElement ? 1 : 0 };
  }
  if (source.kind !== 'image') {
    const key = xVideoPosterKey(source.poster) ?? (url || source.poster);
    if (!key) return;
    const caption = source.kind === 'pixiv-video' ? 'Pixiv · 视频' : key.startsWith('tweet_video:') ? 'X · GIF' : 'X · 视频';
    return { source, key, caption, small: false, rank: Number(element instanceof HTMLVideoElement) + (url.includes('.mp4') ? 2 : 0) };
  }
  if (!(element instanceof HTMLImageElement) || !element.naturalWidth || !/^(https?:\/\/|data:image\/)/i.test(url)) return;
  const art = artworkFromUrl(url);
  const key = art?.site === 'pixiv' ? 'pixiv:' + art.id + ':' + art.page : art ? 'x:' + art.id : url;
  const caption = art?.site === 'pixiv' ? `Pixiv · 第 ${art.page + 1} 张` : art ? 'X' : element.naturalWidth + ' × ' + element.naturalHeight;
  const small = !art && Math.min(element.naturalWidth, element.naturalHeight) < 200;
  return { source, key, caption, small, rank: element.naturalWidth };
}

// 收集面板只用网页已有的预览，不加载视频或动图帧包。
function previewFor(element: MediaElement) {
  if (element instanceof HTMLImageElement || (element instanceof HTMLVideoElement && element.poster)) {
    const preview = document.createElement('img');
    preview.loading = 'lazy';
    preview.referrerPolicy = 'no-referrer';
    preview.src = element instanceof HTMLImageElement ? element.currentSrc || element.src : element.poster;
    preview.alt = element instanceof HTMLImageElement ? element.alt : '';
    return preview;
  }
  const frame = document.createElement('canvas');
  const width = element instanceof HTMLVideoElement ? element.videoWidth : element.width;
  const height = element instanceof HTMLVideoElement ? element.videoHeight : element.height;
  if (width && height) {
    const scale = Math.min(1, 300 / Math.max(width, height));
    frame.width = Math.max(1, Math.round(width * scale));
    frame.height = Math.max(1, Math.round(height * scale));
    frame.getContext('2d')?.drawImage(element, 0, 0, frame.width, frame.height);
  }
  return frame;
}

export function collectPage(targetId: string) {
  if (activeDialog?.isConnected && activeDialog.open) return;
  const sources = new Map<string, NonNullable<ReturnType<typeof candidate>> & { element: MediaElement }>();
  for (const element of pageMedia()) {
    const item = candidate(element);
    if (!item || (sources.get(item.key)?.rank ?? -1) >= item.rank) continue;
    sources.set(item.key, { ...item, element });
  }
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  const dialog = document.createElement('dialog');
  const style = document.createElement('style');
  style.textContent = styles;
  shadow.append(style, dialog);
  dialog.innerHTML = `
    <header><strong>收集本页素材</strong><button class="close" aria-label="关闭">×</button></header>
    <div class="toolbar"><button class="all">全选</button>
      <label title="隐藏短边不足 200 px 的图片，保留已识别的 X 和 Pixiv 作品"><input type="checkbox" class="large" /> 隐藏小图</label>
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
  const entries = Array.from(sources.values(), ({ source, element, caption, small }) => {
    const button = document.createElement('button');
    button.append(previewFor(element), caption);
    button.setAttribute('aria-pressed', 'false');
    button.onclick = () => {
      button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
      refresh();
    };
    grid.append(button);
    return {
      source,
      button,
      small,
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
    for (const { button, small } of entries) button.hidden = large.checked && small;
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
    status.textContent = '本页暂无可收集的素材';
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
    let cancelled = 0;
    let lastError = '';
    status.textContent = '正在保存 0 / ' + total;
    // 小批并发，关闭面板后不再派发新任务。成功项退出选择，失败项可直接重试。
    async function worker() {
      while (dialog.open) {
        const entry = queue.shift();
        if (!entry) return;
        const label = document.createElement('span');
        const batchItem = ++nextBatchItem;
        label.dataset.batch = String(batchItem);
        entry.button.title = '';
        entry.button.append(label);
        try {
          const result = (await browser.runtime.sendMessage({
            type: 'hawk:save-media',
            source: entry.source,
            folderPath: selectedPath,
            targetId,
            batchItem,
          })) as { error?: string; cancelled?: boolean } | undefined;
          if (!result) throw new Error('扩展后台连接已断开，请重试。');
          if (result.error) throw new Error(result.error);
          if (result.cancelled) {
            cancelled++;
          } else {
            entry.button.disabled = true;
            entry.button.setAttribute('aria-pressed', 'false');
          }
        } catch (e) {
          failed++;
          lastError = e instanceof Error ? e.message : String(e);
          entry.button.title = lastError;
        } finally {
          label.remove();
        }
        status.textContent = '正在保存 ' + ++done + ' / ' + total;
      }
    }
    // 连续处理多份视频和动图时，避免同时在内存中展开多个大文件。
    if (queue.some(({ source }) => source.kind !== 'image')) await worker();
    else await Promise.all([worker(), worker(), worker()]);
    status.textContent = '已保存 ' + (done - failed - cancelled) + ' 项'
      + (cancelled ? '，已取消 ' + cancelled + ' 项' : '')
      + (failed ? '，' + failed + ' 项失败 · ' + lastError : '');
    grid.inert = false;
    destination.disabled = large.disabled = false;
    refresh();
  };
}
