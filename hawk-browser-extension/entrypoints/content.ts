// 原生图片拖拽和网页禁用拖拽时的鼠标手势共用同一个投放面板。
// 只在拖动图片时创建界面。目录和输入控件放在关闭的 Shadow DOM 中，避免网页样式和选择器干扰。
// 原生拖拽残影是大图的不透明拷贝，会盖住面板文字 → dragstart 时用 setDragImage 换成小尺寸、半透明轻虚化的缩略图。
// 缩略图从原图同步绘制到 canvas：新建 <img> 再去加载同一 URL 在 dragstart 时往往还没解码，元素只有边框大小（残影只剩几个像素）。
// content script 只负责交互与转发，实际保存/查询/新建经消息交给 background（content script 直连本机服务 会受 CORS 限制）。
// 面板首屏用 background 存在 storage.local 的目录快照先画，再等实时请求替换：
// MV3 后台空闲 30 秒即被回收，内存缓存活不过一次间隔，落盘的快照避免了每次拖拽都要等一轮网络。
import { browser } from 'wxt/browser';
import { collectPage } from '../lib/collect';
import { installProgress } from '../lib/page-progress';
import { openFolderPicker } from '../lib/folder-picker';
import type { FolderView } from '../lib/folders';
import { dragEnabled, quickSave } from '../lib/preferences';
import { currentSource, mediaFromEvent, pageSource, installSaveButton, type MediaElement } from '../lib/page-media';
import { xVideoKey } from '../lib/x-video';
import type { MediaGroup, MediaSource } from '../lib/media';
import { dragGroup } from '../lib/post-group';

const SAVE_MESSAGE = 'hawk:save-media';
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
let drag: {
  element: MediaElement;
  source: MediaSource;
  group?: MediaGroup;
  container: Element;
  startX: number;
  startY: number;
  point?: { x: number; y: number };
  pointerId?: number;
  native: boolean;
} | null = null;
/** setDragImage 的快照源元素（离屏渲染的小缩略图）；浏览器在 dragstart 之后才截图，须保留到拖拽结束 */
let dragThumb: HTMLDivElement | null = null;
let hover: HTMLElement | null = null;
let scrollTimer: number | undefined;
type PendingSave = { source: MediaSource; group?: MediaGroup; targetId?: string };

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
  runAt: 'document_start',
  async main(ctx) {
    installProgress(ctx);
    const [enabled, quick] = await Promise.all([dragEnabled.getValue(), quickSave.getValue()]);
    let dragOn = enabled;
    let quickOn = quick;
    let menu: { src: string; source: MediaSource } | undefined;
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
      if (!message || typeof message !== 'object' || !('type' in message)) return;
      if (message.type === 'hawk:page-ready') return Promise.resolve(ctx.isValid);
      if (message.type === 'hawk:menu-source' && menu && 'src' in message && message.src === menu.src) {
        const { source } = menu;
        menu = undefined;
        return Promise.resolve(source);
      }
      if (message.type !== 'hawk:collect-page' || !('targetId' in message) || typeof message.targetId !== 'string') return;
      collectPage(message.targetId);
      return Promise.resolve(true);
    });
    ctx.onInvalidated(cancelPendingSave);
    installSaveButton(ctx);
    ctx.addEventListener(
      document,
      'contextmenu',
      (e) => {
        if (!e.isTrusted) return;
        menu = undefined;
        const element = mediaFromEvent(e);
        if (!element) return;
        const source = pageSource(element, e);
        if (!source) return;
        if (!quickOn || !e.altKey || e.button !== 2) {
          // 浏览器原生菜单只回传 blob: 地址，菜单打开时先记住该帧内选中的播放器及帖子。
          if (source.kind === 'x-video' && !(element instanceof HTMLCanvasElement)) {
            menu = { src: element.currentSrc || element.src, source };
          }
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        void browser.runtime.sendMessage({ type: SAVE_MESSAGE, source });
      },
      { capture: true },
    );
    const capture = { capture: true };
    ctx.addEventListener(window, 'pointerdown', (e) => {
      if (!dragOn || pendingSave || !e.isTrusted || e.pointerType !== 'mouse' || e.button !== 0) return;
      if (drag) cleanup();
      const element = mediaFromEvent(e);
      if (element) beginDrag(e, element);
    }, capture);
    // 在浏览器开始选字或拖走已有选区前，让 X 视频使用指针手势。单击仍交给播放器。
    ctx.addEventListener(window, 'mousedown', (e) => {
      if (e.isTrusted && e.button === 0 && drag?.source.kind === 'x-video' && drag.pointerId !== undefined) e.preventDefault();
    }, capture);
    ctx.addEventListener(window, 'dragstart', (e) => {
      if (!dragOn || pendingSave || !e.isTrusted) return;
      const element = mediaFromEvent(e);
      if (!drag && element) beginDrag(e, element);
      if (!drag) return;
      drag.native = true;
      createSurface();
      if (element instanceof HTMLImageElement) setDragThumbnail(e, element);
    }, capture);
    // 原生拖拽接管后浏览器会取消指针流；网页阻止 dragstart 时仍可收到鼠标移动。
    ctx.addEventListener(window, 'pointercancel', (e) => {
      if (!drag || !e.isTrusted || drag.pointerId !== e.pointerId) return;
      if (drag.native) drag.pointerId = undefined;
      else cleanup();
    }, capture);
    ctx.addEventListener(window, 'pointermove', (e) => {
      if (!drag || !e.isTrusted || drag.pointerId !== e.pointerId) return;
      if (!(e.buttons & 1)) return cleanup();
      trackDrag(e);
    }, capture);
    ctx.addEventListener(window, 'pointerup', (e) => {
      if (!drag || !e.isTrusted || drag.pointerId !== e.pointerId || e.button !== 0) return;
      drop(e);
    }, capture);
    ctx.addEventListener(window, 'dragover', onDragOver, capture);
    ctx.addEventListener(window, 'drop', (e) => {
      if (drag?.native && e.isTrusted) drop(e);
    }, capture);
    ctx.addEventListener(window, 'dragend', (e) => {
      if (drag && e.isTrusted) cleanup();
    }, capture);
    ctx.addEventListener(window, 'blur', () => {
      if (drag) cleanup();
    });
  },
});

function beginDrag(e: PointerEvent | DragEvent, element: MediaElement) {
  // 模态框外的节点无法接收输入。面板必须属于当前看图弹窗，即使它位于 Shadow DOM 内。
  const modal = e.composedPath().find((el) => el instanceof HTMLDialogElement && el.matches(':modal'));
  const source = pageSource(element, e);
  if (!source) return;
  drag = {
    element,
    source,
    group: dragGroup(element, source),
    container: modal instanceof HTMLDialogElement ? modal : document.documentElement,
    startX: e.clientX,
    startY: e.clientY,
    pointerId: e instanceof PointerEvent ? e.pointerId : undefined,
    native: e instanceof DragEvent,
  };
}

function createSurface() {
  if (surface || !drag) return;
  const host = document.createElement('div');
  host.style.setProperty('all', 'initial', 'important');
  surface = host.attachShadow({ mode: 'closed' });
  injectStyles(surface);
  drag.container.appendChild(host);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onShift, true);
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
  if (!drag?.native || !e.isTrusted || !trackDrag(e)) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
}

function trackDrag({ clientX: x, clientY: y, shiftKey }: MouseEvent) {
  if (!drag) return;
  if (!panel) {
    if (Math.hypot(x - drag.startX, y - drag.startY) < DRAG_THRESHOLD) return;
    // 首图可能比整帖数据先显示。仅在首次展开时复查一次，虚拟列表换图后不重新分组。
    if (!drag.group && drag.source.kind === 'image' && drag.element instanceof HTMLImageElement &&
        drag.element.isConnected && (drag.element.currentSrc || drag.element.src) === drag.source.url) {
      drag.group = dragGroup(drag.element, drag.source);
    }
    createSurface();
    showPanel(x, y);
  }
  drag.point = { x, y };
  if (drag.group) panel?.classList.toggle('hawk-group-mode', shiftKey);
  return highlight();
}

// 首次跨过阈值的 dragover 仍以网页为目标。每次按实际坐标命中，松手时也重新确认。
function dropTarget(x: number, y: number) {
  const target = surface?.elementFromPoint(x, y)?.closest<HTMLElement>('[data-path], [data-action]');
  return target && panel?.contains(target) ? target : null;
}

function highlight() {
  if (!drag?.point) return;
  const { x, y } = drag.point;
  const target = dropTarget(x, y);
  if (target !== hover) {
    hover?.classList.remove('hawk-drop-over');
    hover = target;
    hover?.classList.add('hawk-drop-over');
  }
  const rows = target?.closest<HTMLElement>('.hawk-drop-rows');
  if (rows && rows.scrollHeight > rows.clientHeight) {
    const rect = rows.getBoundingClientRect();
    if (y < rect.top + 24 || y > rect.bottom - 24) {
      scrollTimer ??= window.setTimeout(() => {
        scrollTimer = undefined;
        if (!drag?.point) return;
        rows.scrollTop += drag.point.y < rect.top + 24 ? -12 : 12;
        // 滚动会触发面板的 scroll 监听，继续命中新行；到边界时自然停止。
      }, 55);
      return target;
    }
  }
  stopScrolling();
  return target;
}

function stopScrolling() {
  window.clearTimeout(scrollTimer);
  scrollTimer = undefined;
}

// 靠右时交换两栏顺序，锚点仍落在根目录区，目录列表不会被挤出视口。
function positionPanel(el: HTMLElement, x: number, y: number) {
  const margin = 8;
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  const flip = x > window.innerWidth / 2;
  if (flip) el.style.flexDirection = 'row-reverse';
  // 将指针锚在投放区中部，给跨过阈值后继续移动的鼠标留出余量。
  const anchor = el.querySelector<HTMLElement>('.hawk-drop-zone')!;
  const offset = anchor.offsetLeft + anchor.offsetWidth / 2;
  const left = x - offset;
  el.style.left = Math.max(margin, Math.min(left, window.innerWidth - width - margin)) + 'px';
  el.style.top = Math.max(margin, Math.min(y - anchor.offsetTop - anchor.offsetHeight / 2, window.innerHeight - height - margin)) + 'px';
}

function showPanel(x: number, y: number) {
  const group = drag?.group;
  const groupLabel = group?.site === 'x' ? `保存整组 · ${group.items.length} 项` : '保存整组';
  foldersLoaded = false;
  panel = document.createElement('div');
  panel.className = 'hawk-drop-panel';
  panel.popover = 'manual';
  // 在 Shadow DOM 内跨行时，浏览器可能只向新行发送 dragenter，窗口收不到 dragover。
  panel.addEventListener('dragenter', onDragOver);
  panel.addEventListener('scroll', highlight, true);
  panel.style.visibility = 'hidden'; // 先渲染量尺寸，定位后再显示，避免闪烁
  panel.innerHTML = `
    <div class="hawk-drop-root">
      <div class="hawk-drop-zone" data-path="">
        ${FOLDER_ICON}
        <span class="hawk-drop-zone-title">${group ? '仅保存当前项' : '保存到 hawk'}</span>
        ${group ? `<span class="hawk-drop-shift-title">${groupLabel}</span>` : ''}
        <small class="hawk-drop-target">根目录</small>
      </div>
      ${group ? `<div class="hawk-drop-group" data-path="" data-group>
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
          <rect x="7" y="3" width="14" height="14" rx="2"/><path d="M3 7v12a2 2 0 0 0 2 2h12M11 10h6m-3-3v6"/>
        </svg>
        <span class="hawk-drop-zone-title">${groupLabel}</span>
        <small>${group.site === 'pixiv' ? '作品全部页 · ' : ''}根目录</small>
      </div>` : ''}
    </div>
    <div class="hawk-drop-lists">
      <div class="hawk-drop-recent-title">最近使用${group ? '<span class="hawk-group-tip">按住 Shift 保存整组</span>' : ''}</div>
      <div class="hawk-drop-rows" data-action="choose">
        <div class="hawk-drop-hint">加载中…</div>
      </div>
      <div class="hawk-drop-choose" data-action="choose">搜索或选择文件夹…</div>
      <div class="hawk-drop-create" data-action="create">＋ 新建文件夹</div>
    </div>`;
  surface?.appendChild(panel);
  panel.showPopover();

  // 量出实际尺寸后锚定到指针处，再显示
  positionPanel(panel, x, y);
  // 靠近窗口底部时面板会向上展开，确保首次松手仍命中单项区。
  if (group) {
    const root = panel.querySelector<HTMLElement>('.hawk-drop-root')!;
    const bounds = root.getBoundingClientRect();
    if (y > bounds.top + bounds.height / 2) root.style.flexDirection = 'column-reverse';
  }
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
  highlight();
}

function renderRecentFolders(folders: FolderView['recent']) {
  if (!panel) {
    return;
  }
  const rows = panel.querySelector<HTMLElement>('.hawk-drop-rows')!;
  rows.innerHTML = '';
  if (folders.length === 0) {
    rows.innerHTML = '<div class="hawk-drop-hint">拖到这里选择文件夹</div>';
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const node of folders) fragment.appendChild(makeRecentRow(node));
  rows.appendChild(fragment);
}

function makeRecentRow(node: FolderView['recent'][number]): HTMLElement {
  const row = document.createElement('div');
  row.className = 'hawk-drop-row';
  row.title = node.path;
  row.dataset.path = node.path;
  row.insertAdjacentHTML('beforeend', `${FOLDER_ICON}<span class="hawk-drop-row-name">${escapeHtml(node.name)}</span>`);
  const slash = node.path.lastIndexOf('/');
  if (slash >= 0) {
    const parent = document.createElement('small');
    parent.textContent = node.path.slice(0, slash).replaceAll('/', ' › ');
    row.appendChild(parent);
  }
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
      ...pending,
      targetId,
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
  input.placeholder = '文件夹名称';
  input.setAttribute('aria-label', '文件夹名称');
  input.setAttribute('aria-keyshortcuts', 'Enter');
  input.enterKeyHint = 'done';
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
      ...pending,
      targetId,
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

function drop(e: MouseEvent) {
  const target = panel && dropTarget(e.clientX, e.clientY);
  if (!drag || !target) return cleanup();
  e.preventDefault();
  e.stopPropagation();
  // 网页捕获指针时，鼠标松开后还可能对原链接派发 click。
  if (e instanceof PointerEvent) {
    const cancelClick = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('click', cancelClick, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener('click', cancelClick, true), 0);
  }
  const group = e.shiftKey || target.hasAttribute('data-group') ? drag.group : undefined;
  const source = !group && drag.source.kind === 'x-video' && !xVideoKey(drag.source.url)
    ? currentSource(drag.element, drag.source) ?? drag.source
    : drag.source;
  const save = { source, group, targetId: lastFolders?.key };
  const { path, action } = target.dataset;
  if (path !== undefined) {
    cleanup();
    void browser.runtime.sendMessage({ type: SAVE_MESSAGE, ...save, ...(path ? { folderPath: path } : {}) });
    return;
  }
  pendingSave = save;
  cleanup();
  if (action === 'choose') void enterFolderPicker();
  else enterNamingMode();
}

function cleanup() {
  drag = null;
  stopScrolling();
  hover?.classList.remove('hawk-drop-over');
  hover = null;
  removeDragThumbnail();
  if (pendingSave) return; // 命名或选择期间，dragend 只结束拖拽。
  // 移除正在输入的命名框会同步触发 blur。先清空状态，避免再次移除同一节点。
  const host = surface?.host;
  surface = null;
  panel = null;
  host?.remove();
  window.removeEventListener('keydown', onKeyDown, true);
  window.removeEventListener('keyup', onShift, true);
}

function onShift(e: KeyboardEvent) {
  if (drag?.group && e.key === 'Shift') panel?.classList.toggle('hawk-group-mode', e.shiftKey);
}

/** Esc 取消本次拖拽保存（HTML5 拖拽无法编程取消，只能收起面板并忽略 drop） */
function onKeyDown(e: KeyboardEvent) {
  onShift(e);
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
  inset: auto;
  margin: 0;
  width:min(512px,calc(100vw - 16px));
  height:min(360px,calc(100vh - 16px));
  overflow:hidden;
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
.hawk-drop-root {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 43%;
  min-width: 0;
}
.hawk-drop-zone,
.hawk-drop-group {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  border: 1.5px dashed #3a4150;
  border-radius: 10px;
  color: #8a8f98;
  text-align: center;
}
.hawk-drop-zone svg {
  width: 64px;
  height: 64px;
  stroke-width: 1.2;
}
.hawk-drop-root:has(.hawk-drop-group) .hawk-drop-zone svg {
  width: 38px;
  height: 38px;
}
.hawk-drop-group {
  flex: .8;
  gap: 7px;
  background: #1f283a;
  border-color: #445c8b;
  color: #a9c5ff;
}
.hawk-drop-zone-title, .hawk-drop-shift-title {
  font-size: 15px;
  color: #d6d9de;
}
.hawk-drop-shift-title, .hawk-group-mode .hawk-drop-zone .hawk-drop-zone-title {
  display: none;
}
.hawk-group-mode .hawk-drop-shift-title { display: block; }
.hawk-drop-group .hawk-drop-zone-title, .hawk-drop-shift-title {
  color: #d8e5ff;
  font-weight: 600;
}
.hawk-drop-root small {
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
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0 10px 4px;
  color: #737984;
  font-size: 11px;
  font-weight: 600;
}
.hawk-group-tip {
  color: #aec7ff;
  padding: 2px 6px;
  border-radius: 4px;
  background: #26334c;
}
.hawk-group-mode .hawk-group-tip {
  background: #3365ce;
  color: white;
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
.hawk-drop-row-name, .hawk-drop-row small {
  overflow: hidden;
  text-overflow: ellipsis;
}
.hawk-drop-row small {
  margin-left: auto;
  max-width: 48%;
  color: #a4adba;
  font-size: 11px;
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
  border: 1px solid #3b4866;
  border-radius: 8px;
  background: #222c41;
  color: #ccdcff;
}
.hawk-drop-create {
  border: 0;
  color: #82a6ff;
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
  margin-block: auto;
  padding: 10px 12px;
  color: #9198a3;
  font-size: 13px;
  text-align: center;
  overflow-wrap: anywhere;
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
