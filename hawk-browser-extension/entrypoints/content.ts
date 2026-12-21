// 拖过阈值后在指针下方显示根目录投放区，文件夹列表根据窗口空间决定展开方向。
// 只在拖动图片时创建界面。目录和输入控件放在关闭的 Shadow DOM 中，避免网页样式和选择器干扰。
// 原生拖拽残影是大图的不透明拷贝，会盖住面板文字 → dragstart 时用 setDragImage 换成小尺寸、半透明轻虚化的缩略图。
// 缩略图从原图同步绘制到 canvas：新建 <img> 再去加载同一 URL 在 dragstart 时往往还没解码，元素只有边框大小（残影只剩几个像素）。
// content script 只负责交互与转发，实际保存/查询/新建经消息交给 background（content script 直连本机服务 会受 CORS 限制）。
// 面板首屏用 background 存在 storage.local 的目录快照先画，再等实时请求替换：
// MV3 后台空闲 30 秒即被回收，内存缓存活不过一次间隔，落盘的快照避免了每次拖拽都要等一轮网络。
import { browser } from 'wxt/browser';
import { collectPage } from '../lib/collect';
import { openFolderPicker } from '../lib/folder-picker';
import type { FolderView } from '../lib/folders';
import { dragEnabled, quickSave } from '../lib/preferences';
import type { FolderNode as TreeNode } from '../lib/api';

const SAVE_MESSAGE = 'hawk:save-image';
const GET_FOLDERS_MESSAGE = 'hawk:get-folders';
const CREATE_FOLDER_MESSAGE = 'hawk:create-folder';
const NOTIFY_MESSAGE = 'hawk:notify';

/** 拖过多少像素后浮出保存面板：面板出现后指针就落在保存区上，误触发会直接入库，阈值要比一般拖拽更大 */
const DRAG_THRESHOLD = 80;
/** 拖拽残影缩略图的最大宽高（px） */
const DRAG_THUMB_MAX = 120;

const FOLDER_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';

let surface: ShadowRoot | null = null;
let panel: HTMLDivElement | null = null;
let draggedSrc: string | null = null;
/** setDragImage 的快照源元素（离屏渲染的小缩略图）；浏览器在 dragstart 之后才截图，须保留到拖拽结束 */
let dragThumb: HTMLDivElement | null = null;
let startX = 0;
let startY = 0;
let dragging = false;
type PendingSave = { url: string; pageUrl: string; targetId?: string };

/** 投到后续选择区后待保存的图片（命名或完整选择期间保留） */
let pendingSave: PendingSave | null = null;
/** 完整选择器打开期间，由选择器自己处理 Esc，拖拽面板不再抢先取消。 */
let choosingFolder: PendingSave | null = null;
let folderPickerAbort: AbortController | null = null;
/** 本次面板的实时目录是否已到：到了之后首屏快照不再回填，避免旧数据盖掉新数据 */
let foldersLoaded = false;

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  allFrames: true, // iframe 里的图片也能拖：面板出现在图片所在的文档内
  async main(ctx) {
    const [drag, quick] = await Promise.all([dragEnabled.getValue(), quickSave.getValue()]);
    let dragOn = drag;
    let quickOn = quick;
    ctx.onInvalidated(
      dragEnabled.watch((value) => {
        dragOn = value;
        if (!value) cancelPendingSave();
      }),
    );
    ctx.onInvalidated(
      quickSave.watch((value) => {
        quickOn = value;
      }),
    );
    browser.runtime.onMessage.addListener((message: unknown) => {
      if (
        typeof message !== 'object' ||
        !message ||
        !('type' in message) ||
        message.type !== 'hawk:collect-page' ||
        !('targetId' in message) ||
        typeof message.targetId !== 'string'
      )
        return;
      collectPage(message.targetId);
      return Promise.resolve(true);
    });
    ctx.onInvalidated(cancelPendingSave);
    ctx.addEventListener(
      document,
      'contextmenu',
      (e) => {
        if (!quickOn || !e.isTrusted || !e.altKey || e.button !== 2) return;
        const img = e.composedPath().find((el) => el instanceof HTMLImageElement);
        if (!(img instanceof HTMLImageElement)) return;
        const url = img.currentSrc || img.src;
        if (!url) return;
        e.preventDefault();
        e.stopPropagation();
        void browser.runtime.sendMessage({
          type: SAVE_MESSAGE,
          url,
          pageUrl: location.href,
        });
      },
      { capture: true },
    );
    ctx.addEventListener(
      document,
      'dragstart',
      (e) => {
        if (dragOn && e.isTrusted) onDragStart(e);
      },
      { capture: true },
    );
    ctx.addEventListener(document, 'dragover', onDragOver, { capture: true });
  },
});

function onDragStart(e: DragEvent) {
  const img = (e.target as HTMLElement | null)?.closest?.('img');
  const src = img?.currentSrc || img?.src;
  if (!img || !src) {
    return; // 非图片拖拽（文本、链接等）不介入
  }
  cancelPendingSave();
  const host = document.createElement('div');
  host.style.setProperty('all', 'initial', 'important');
  surface = host.attachShadow({ mode: 'closed' });
  injectStyles(surface);
  document.documentElement.appendChild(host);
  draggedSrc = src;
  setDragThumbnail(e, img);
  startX = e.clientX;
  startY = e.clientY;
  dragging = true;
  // 拖动开始即预取；跨过阈值后面板复用后台的同一请求。预取失败不弹通知，面板加载会展示错误
  void browser.runtime.sendMessage({ type: GET_FOLDERS_MESSAGE }).catch(() => {});
  window.addEventListener('dragend', cleanup, true); // 落在面板之外也要收起
  window.addEventListener('keydown', onKeyDown, true);
}

/** 用离屏小缩略图替换原生拖拽残影：元素须真实渲染（不能 display:none/opacity:0），
 *  固定在视口外即可；setDragImage 必须在 dragstart 处理器内同步调用，元素保留到 cleanup 再移除。
 *  直接拿原图同步绘制 canvas：原图此刻必然已解码，而新建 <img> 再加载同一 URL 在 dragstart
 *  时通常还没拿到尺寸，缩略图会退化成只剩边框的几个像素。 */
function setDragThumbnail(e: DragEvent, source: HTMLImageElement) {
  if (!e.dataTransfer) {
    return;
  }
  removeDragThumbnail();
  const { width, height } = thumbnailSize(source);
  const thumb = document.createElement('div');
  thumb.className = 'hawk-drag-thumb';

  const canvas = document.createElement('canvas');
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(width * dpr));
  canvas.height = Math.max(1, Math.round(height * dpr));
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d');
  let drawn = false;
  try {
    if (ctx && source.complete && source.naturalWidth > 0) {
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      drawn = true;
    }
  } catch {
    // 原图尚未解码等极端情况：退化为带固定尺寸的 <img>，至少残影尺寸正确
  }
  if (drawn) {
    thumb.appendChild(canvas);
  } else {
    const fallback = document.createElement('img');
    fallback.src = source.currentSrc || source.src;
    fallback.width = width;
    fallback.height = height;
    thumb.appendChild(fallback);
  }
  surface?.appendChild(thumb);
  e.dataTransfer.setDragImage(thumb, Math.round(width / 2), Math.round(height / 2)); // 指针落在缩略图中心
  dragThumb = thumb;
}

/** 缩略图尺寸：按原图固有尺寸等比缩到 DRAG_THUMB_MAX 以内，小图不放大 */
function thumbnailSize(source: HTMLImageElement): {
  width: number;
  height: number;
} {
  const rect = source.getBoundingClientRect();
  const w = source.naturalWidth || rect.width || DRAG_THUMB_MAX;
  const h = source.naturalHeight || rect.height || DRAG_THUMB_MAX;
  const scale = Math.min(1, DRAG_THUMB_MAX / Math.max(w, h));
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

function removeDragThumbnail() {
  dragThumb?.remove();
  dragThumb = null;
}

function onDragOver(e: DragEvent) {
  if (!dragging || panel || !e.isTrusted) {
    return;
  }
  const dx = e.clientX - startX;
  const dy = e.clientY - startY;
  if (Math.hypot(dx, dy) >= DRAG_THRESHOLD) {
    showPanel(e.clientX, e.clientY);
  }
}

// 靠右时交换两栏顺序，锚点仍落在根目录区，目录列表不会被挤出视口。
function positionPanel(el: HTMLElement, x: number, y: number) {
  const margin = 8;
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  const flip = x > window.innerWidth / 2;
  if (flip) el.style.flexDirection = 'row-reverse';
  const left = flip ? x - width + 52 : x - 52;
  el.style.left = Math.max(margin, Math.min(left, window.innerWidth - width - margin)) + 'px';
  el.style.top = Math.max(margin, Math.min(y - 36, window.innerHeight - height - margin)) + 'px';
}

function showPanel(x: number, y: number) {
  foldersLoaded = false;
  panel = document.createElement('div');
  panel.className = 'hawk-drop-panel';
  panel.style.visibility = 'hidden'; // 先渲染量尺寸，定位后再显示，避免闪烁
  panel.innerHTML = `
    <div class="hawk-drop-zone" title="保存到根目录">
      <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
      </svg>
      <span class="hawk-drop-zone-title">保存到 hawk</span>
      <small class="hawk-drop-target">根目录</small>
    </div>
    <div class="hawk-drop-lists">
      <div class="hawk-drop-recent-title">最近使用</div>
      <div class="hawk-drop-rows">
        <div class="hawk-drop-hint">加载中…</div>
      </div>
      <div class="hawk-drop-choose" title="拖入图片后选择任意文件夹">
        <span class="hawk-drop-choose-label">选择文件夹…</span>
      </div>
      <div class="hawk-drop-create" title="拖入图片以新建文件夹并保存">
        <span class="hawk-drop-create-label">＋ 新建文件夹</span>
      </div>
    </div>`;
  makeDroppable(panel.querySelector('.hawk-drop-zone')!, { folderPath: '' }); // 空串 = 存根目录
  makeDroppable(panel.querySelector('.hawk-drop-choose')!, { action: 'choose' });
  const createBlock = panel.querySelector<HTMLElement>('.hawk-drop-create')!;
  makeDroppable(createBlock, { action: 'create' });
  surface?.appendChild(panel);

  // 量出实际尺寸后锚定到指针处，再显示
  positionPanel(panel, x, y);
  panel.style.visibility = '';

  // 先画上次的目录占位，再拉这次的实时目录替换
  if (lastFolders) {
    applyFolders(lastFolders); // 本页上次的目录：同步画，连后台唤醒都不用等
  } else {
    void paintCachedFolders(); // 本页头一回：拿 background 存的快照
  }
  void loadFolders();
}

/** 本页上次画出来的目录：同一页里再拖同步就能画出来，不必等后台（service worker 可能已休眠） */
let lastFolders: FolderView | null = null;

async function paintCachedFolders() {
  const owner = panel;
  const cached = (await browser.runtime.sendMessage({ type: GET_FOLDERS_MESSAGE, cacheOnly: true }).catch(() => null)) as FolderView | null;
  if (cached && panel === owner && !foldersLoaded) applyFolders(cached);
}

async function loadFolders() {
  const owner = panel;
  const rows = owner?.querySelector<HTMLElement>('.hawk-drop-rows');
  if (!owner || !rows) return;
  try {
    const data = (await browser.runtime.sendMessage({
      type: GET_FOLDERS_MESSAGE,
    })) as FolderView;
    if (panel !== owner) return;
    foldersLoaded = true;
    applyFolders(data);
  } catch (e) {
    if (panel !== owner) return;
    foldersLoaded = true;
    lastFolders = null;
    const target = owner.querySelector('.hawk-drop-target');
    if (target) target.textContent = '未连接';
    const reason = e instanceof Error ? e.message : String(e);
    rows.innerHTML = `<div class="hawk-drop-hint">${escapeHtml(reason || '加载失败')}</div>`;
  }
}

function applyFolders(data: FolderView) {
  if (!panel) return;
  lastFolders = data;
  if (panel.querySelector('.hawk-drop-naming') || choosingFolder) return;
  const target = panel.querySelector<HTMLElement>('.hawk-drop-target');
  if (target) target.textContent = `${data.targetLabel} · 根目录`;
  const rows = panel.querySelector<HTMLElement>('.hawk-drop-rows')!;
  const scrollTop = rows.scrollTop;
  renderRecentFolders(data.recent);
  rows.scrollTop = scrollTop;
}

function renderRecentFolders(folders: TreeNode[]) {
  if (!panel) {
    return;
  }
  const rows = panel.querySelector<HTMLElement>('.hawk-drop-rows')!;
  rows.innerHTML = '';
  if (folders.length === 0) {
    rows.innerHTML = '<div class="hawk-drop-hint">暂无最近使用<br>可拖到下方选择任意文件夹</div>';
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const node of folders) fragment.appendChild(makeRecentRow(node));
  rows.appendChild(fragment);
}

function makeRecentRow(node: TreeNode): HTMLElement {
  const row = document.createElement('div');
  row.className = 'hawk-drop-row';
  row.title = node.path;
  row.dataset.path = node.path;
  row.insertAdjacentHTML('beforeend', `${FOLDER_ICON}<span class="hawk-drop-row-name">${escapeHtml(node.name)}</span>`);
  makeDroppable(row, { folderPath: node.path });
  return row;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/** 拖到「选择文件夹」后保留待保存图片，选择或新建目录再继续原保存链路。 */
async function enterFolderPicker() {
  const pending = pendingSave;
  if (!pending || choosingFolder) return;
  let abort: AbortController | null = null;
  try {
    const data = lastFolders ?? ((await browser.runtime.sendMessage({ type: GET_FOLDERS_MESSAGE })) as FolderView);
    if (pendingSave !== pending) return;
    const expectedTarget = pending.targetId ?? data.key;
    choosingFolder = pending;
    if (panel) panel.style.visibility = 'hidden';
    abort = new AbortController();
    folderPickerAbort = abort;
    const choice = await openFolderPicker(data, '', abort.signal);
    if (folderPickerAbort === abort) folderPickerAbort = null;
    if (choosingFolder === pending) choosingFolder = null;
    if (pendingSave !== pending) return;
    if (!choice) {
      cancelPendingSave();
      return;
    }
    const folderPath = choice.kind === 'folder' ? choice.path : choice.name;
    let targetId = expectedTarget;
    if (choice.kind === 'create') {
      targetId = await browser.runtime.sendMessage({
        type: CREATE_FOLDER_MESSAGE,
        value: choice.name,
        targetId: expectedTarget,
      });
    }
    if (pendingSave !== pending) return;
    pendingSave = null;
    cleanup();
    void browser.runtime.sendMessage({
      type: SAVE_MESSAGE,
      targetId,
      url: pending.url,
      pageUrl: pending.pageUrl,
      ...(folderPath ? { folderPath } : {}),
    });
  } catch (e) {
    void browser.runtime.sendMessage({
      type: NOTIFY_MESSAGE,
      message: `选择文件夹失败：${e instanceof Error ? e.message : String(e)}`,
    });
    if (pendingSave === pending) cancelPendingSave();
  } finally {
    if (folderPickerAbort === abort) folderPickerAbort = null;
    if (choosingFolder === pending) choosingFolder = null;
  }
}

/** 新建文件夹：区块切换为内联输入。pendingSave 存在时（拖入图片触发），命名后连图片一起入库 */
function enterNamingMode() {
  const block = panel?.querySelector<HTMLElement>('.hawk-drop-create');
  if (!panel || !block || block.querySelector('input')) {
    return;
  }
  block.classList.add('hawk-drop-naming');
  block.innerHTML = '';
  const input = document.createElement('input');
  input.className = 'hawk-drop-create-input';
  input.placeholder = '输入文件夹名，回车保存';
  input.addEventListener('blur', cancelPendingSave);
  block.appendChild(input);
  input.focus();

  input.addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.isComposing) return;
    if (e.key === 'Escape') {
      e.stopPropagation(); // 面板级的 Esc 取消统一走这里
      cancelPendingSave();
      return;
    }
    if (e.key === 'Enter' && !e.repeat) {
      e.stopPropagation();
      void submitNaming(input.value.trim());
    }
  });
}

async function submitNaming(name: string) {
  const pending = pendingSave;
  cancelPendingSave();
  if (!name || !pending) return;
  try {
    const targetId = await browser.runtime.sendMessage({
      type: CREATE_FOLDER_MESSAGE,
      value: name,
      targetId: pending.targetId,
    });
    await browser.runtime.sendMessage({
      type: SAVE_MESSAGE,
      targetId,
      url: pending.url,
      pageUrl: pending.pageUrl,
      folderPath: name,
    });
  } catch (e) {
    void browser.runtime.sendMessage({
      type: NOTIFY_MESSAGE,
      message: `创建文件夹失败：${e instanceof Error ? e.message : String(e)}`,
    });
  }
}

/** 取消后续选择：收起拖拽面板并丢弃待保存图片。 */
function cancelPendingSave() {
  folderPickerAbort?.abort();
  folderPickerAbort = null;
  choosingFolder = null;
  pendingSave = null;
  cleanup();
}

/** 让元素成为投放目标；可直接选择目录，也可进入完整选择器或新建流程。 */
function makeDroppable(el: HTMLElement, extra: { folderPath: string } | { action: 'choose' | 'create' }) {
  el.addEventListener('dragover', (e) => {
    e.preventDefault(); // 必须阻止默认，否则无法触发 drop
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    el.classList.add('hawk-drop-over');
  });
  el.addEventListener('dragleave', (e) => {
    if (!(e.relatedTarget instanceof Node) || !el.contains(e.relatedTarget)) el.classList.remove('hawk-drop-over');
  });
  el.addEventListener('drop', (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    const src = draggedSrc;
    const pageUrl = location.href;
    if (!src) {
      cleanup();
      return;
    }
    if ('folderPath' in extra) {
      // 投到文件夹行 / 根目录区域：直接保存
      cleanup();
      void browser.runtime.sendMessage({
        type: SAVE_MESSAGE,
        targetId: lastFolders?.key,
        url: src,
        pageUrl,
        ...(extra.folderPath ? { folderPath: extra.folderPath } : {}),
      });
      return;
    }
    // 后续选择期间 dragend 只结束拖拽态，面板保留到选择完成。
    pendingSave = { url: src, pageUrl, targetId: lastFolders?.key };
    draggedSrc = null;
    if (extra.action === 'choose') void enterFolderPicker();
    else enterNamingMode();
  });
}

function cleanup() {
  removeDragThumbnail(); // 拖拽已结束，残影快照源一并移除（命名模式分支同样适用）
  if (pendingSave) {
    // 命名或选择目录模式：dragend 会走到这里，但面板要保留，只解除拖拽态
    dragging = false;
    draggedSrc = null;
    window.removeEventListener('dragend', cleanup, true);
    return;
  }
  if (!dragging && !panel) {
    return;
  }
  dragging = false;
  draggedSrc = null;
  // 移除正在输入的命名框会同步触发 blur。先清空状态，避免再次移除同一节点。
  const host = surface?.host;
  surface = null;
  panel = null;
  host?.remove();
  window.removeEventListener('dragend', cleanup, true);
  window.removeEventListener('keydown', onKeyDown, true);
}

/** Esc 取消本次拖拽保存（HTML5 拖拽无法编程取消，只能收起面板并忽略 drop） */
function onKeyDown(e: KeyboardEvent) {
  if (!choosingFolder && !e.isComposing && e.key === 'Escape') {
    cancelPendingSave();
  }
}

function injectStyles(root: ShadowRoot) {
  const style = document.createElement('style');
  style.textContent = `
/* 拖拽残影的快照源：离屏渲染的小缩略图；max 尺寸须与 DRAG_THUMB_MAX 一致。
   opacity / filter 会烘焙进快照 —— 这正是残影半透明 + 轻虚化的实现方式；
   但不能用来隐身（display:none、opacity:0 快照变空，transform 会位移快照），只能移出视口 */
.hawk-drag-thumb {
  position: fixed;
  top: -10000px;
  left: -10000px;
  opacity: 0.1;
  filter: blur(1.5px);
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.75);
  background: rgba(22, 24, 29, 0.9);
}
.hawk-drag-thumb canvas,
.hawk-drag-thumb img {
  display: block;
  max-width: 120px;
  max-height: 120px;
}
.hawk-drop-panel, .hawk-drop-panel * { box-sizing:border-box; }
.hawk-drop-panel {
  position: fixed;
  width:min(512px,calc(100vw - 16px));
  height:min(360px,calc(100vh - 16px));
  overflow:hidden;
  z-index: 2147483647;
  display: flex;
  gap: 12px;
  padding: 14px;
  border-radius: 14px;
  border: 1px solid #2c313a;
  background: rgba(22, 24, 29, 0.96);
  box-shadow: 0 12px 44px rgba(0, 0, 0, 0.55);
  color: #d6d9de;
  font: 14px/1.5 system-ui, 'Segoe UI', 'Microsoft YaHei', sans-serif;
}
/* 左：大投放区（Eagle 式），随右栏高度撑开 */
.hawk-drop-zone {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: 43%;
  min-width:0;
  border: 1.5px dashed #3a4150;
  border-radius: 10px;
  color: #8a8f98;
  text-align: center;
}
.hawk-drop-zone-title {
  font-size: 15px;
  color: #d6d9de;
}
.hawk-drop-zone small {
  max-width: 94%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}
/* 右：文件夹树 + 新建区块 */
.hawk-drop-lists {
  display: flex;
  flex-direction: column;
  flex:1;
  min-width:0;
}
.hawk-drop-recent-title {
  padding: 0 10px 4px;
  color: #737984;
  font-size: 11px;
  font-weight: 600;
}
.hawk-drop-rows {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  padding-right: 2px;
  /* 细滚动条：Firefox 走 scrollbar-*，Chromium/Safari 走 ::-webkit-scrollbar */
  scrollbar-width: thin;
  scrollbar-color: #3a4150 transparent;
}
.hawk-drop-rows::-webkit-scrollbar {
  width: 8px;
}
.hawk-drop-rows::-webkit-scrollbar-track {
  background: transparent;
}
.hawk-drop-rows::-webkit-scrollbar-thumb {
  border: 2px solid transparent;
  border-radius: 999px;
  background: #3a4150;
  background-clip: padding-box;
}
.hawk-drop-rows::-webkit-scrollbar-thumb:hover {
  background-color: #4d5563;
}
.hawk-drop-row {
  flex:none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 14px;
  white-space: nowrap;
  overflow: hidden;
  cursor: default;
}
.hawk-drop-row svg {
  flex: none;
  color: #8a8f98;
}
.hawk-drop-row:hover {
  background: #23272f;
}
.hawk-drop-row-name {
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 完整选择与新建投放区 */
.hawk-drop-choose,
.hawk-drop-create {
  padding: 10px 12px;
  border-top: 1px solid #2c313a;
  text-align: center;
  cursor: pointer;
}
.hawk-drop-choose {
  margin-top: 8px;
  color: #d6d9de;
}
.hawk-drop-create {
  color: #4a7dff;
}
.hawk-drop-choose-label,
.hawk-drop-create-label {
  font-size: 14px;
}
.hawk-drop-choose:hover {
  color: #fff;
}
.hawk-drop-create:hover {
  color: #5d8bff;
}
.hawk-drop-naming {
  cursor: default;
}
.hawk-drop-create-input {
  box-sizing: border-box;
  width: 100%;
  padding: 8px 10px;
  border: 1px solid #4a7dff;
  border-radius: 6px;
  background: #1d2026;
  color: #d6d9de;
  font: 14px/1.4 system-ui, 'Segoe UI', 'Microsoft YaHei', sans-serif;
}
.hawk-drop-create-input:focus {
  outline: none;
}
.hawk-drop-hint {
  padding: 10px 12px;
  color: #6b7078;
  font-size: 13px;
}
.hawk-drop-over {
  border-color: #4a7dff !important;
  background: rgba(74, 125, 255, 0.2) !important;
  color: #fff !important;
}
.hawk-drop-over svg {
  color: #fff !important;
}`;
  root.appendChild(style);
}
