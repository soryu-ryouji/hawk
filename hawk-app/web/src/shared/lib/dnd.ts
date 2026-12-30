// 拖拽共享工具：库内素材拖拽（网格 → 侧栏文件夹/分类/标签）与外部文件拖拽（Finder → 侧栏结构化导入）。
// 拖拽源在 dragstart 写入 item id 列表；放置端在 dragover 期间只能读到 types（数据受保护），drop 时才可读数据。
import { shell } from './platform';

export const ITEMS_MIME = 'application/x-hawk-items';

// 原生拖拽取消了 HTML dragstart，没有对应的 dragend。下一次指针活动清理取消或在窗口外结束的拖拽。
let nativeKeys: string[] | null = null;
function clearNativeDrag() {
  nativeKeys = null;
  window.removeEventListener('pointerdown', clearNativeDrag, true);
  window.removeEventListener('mousemove', clearAfterRelease, true);
  window.removeEventListener('drop', afterDrop, true);
}
function clearAfterRelease(e: MouseEvent) {
  if (!e.buttons) clearNativeDrag();
}
function afterDrop() {
  setTimeout(clearNativeDrag, 0);
}
export function startNativeItemsDrag(keys: string[], paths: string[], remoteToken?: string, preview?: string) {
  nativeKeys = [...keys];
  window.addEventListener('pointerdown', clearNativeDrag, true);
  window.addEventListener('mousemove', clearAfterRelease, true);
  window.addEventListener('drop', afterDrop, true);
  if (preview) shell.dragFiles(paths, remoteToken, preview);
  else if (remoteToken) shell.dragFiles(paths, remoteToken);
  else shell.dragFiles(paths);
}
function nativeDrag(e: DragEvent) {
  return nativeKeys && e.dataTransfer?.types?.includes('Files');
}

/** dragstart 侧：写入被拖拽的 item id 列表（调用方保证与当前选择语义一致） */
export function startItemsDrag(e: DragEvent, ids: string[]) {
  if (!e.dataTransfer) {
    return;
  }
  e.dataTransfer.setData(ITEMS_MIME, JSON.stringify(ids));
  e.dataTransfer.effectAllowed = 'move';
}

/** dragover 侧：仅当拖拽的是素材时放行（preventDefault 是允许 drop 的前提），否则返回 false。
 *  命中时必须 stopPropagation：useDropZone(document) 在 document 级也 cancel dragover/dragenter，
 *  按 DnD 处理模型冒泡后被 cancel 的【最外层】元素会成为 current target——drop 将落到 document 而非行上。 */
export function itemsDragOver(e: DragEvent): boolean {
  if (!e.dataTransfer || (!nativeDrag(e) && !e.dataTransfer.types.includes(ITEMS_MIME))) return false;
  e.preventDefault();
  e.stopPropagation();
  e.dataTransfer.dropEffect = nativeDrag(e) ? 'copy' : 'move';
  return true;
}

/** dragenter 侧：命中素材拖拽时同样阻断冒泡（document 级 dragenter cancel 同样会劫持 drop 目标） */
export function isItemsDrag(e: DragEvent): boolean {
  if (!nativeDrag(e) && !e.dataTransfer?.types.includes(ITEMS_MIME)) {
    return false;
  }
  e.stopPropagation();
  return true;
}

/** drop 侧：取出 id 列表；非素材拖拽返回 null */
export function readItemsDrop(e: DragEvent): string[] | null {
  if (nativeKeys && nativeDrag(e)) {
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === nativeKeys.length && files.every((file) => shell.isOutgoingFile(file))) {
      e.preventDefault();
      e.stopPropagation();
      return nativeKeys;
    }
    clearNativeDrag();
  }
  const raw = e.dataTransfer?.getData(ITEMS_MIME);
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as string[];
  } catch {
    return null;
  }
}

// ---- 外部文件拖拽（系统文件管理器/浏览器 → 窗口）：与素材拖拽同模式的判定/放行工具 ----

/** dragover 侧：仅当拖拽的是外部文件时放行（阻断冒泡的理由同 itemsDragOver） */
export function filesDragOver(e: DragEvent): boolean {
  if (!e.dataTransfer?.types.includes('Files')) {
    return false;
  }
  e.preventDefault();
  e.stopPropagation();
  e.dataTransfer.dropEffect = 'copy';
  return true;
}

/** dragenter 侧：外部文件拖拽命中时阻断冒泡（与 isItemsDrag 对称，防 document 级劫持 drop 目标） */
export function isFilesDrag(e: DragEvent): boolean {
  if (!e.dataTransfer?.types.includes('Files')) {
    return false;
  }
  e.stopPropagation();
  return true;
}

/** drop 侧：取出目录/文件 entry 列表（文件夹递归展开由 importer 的收集逻辑负责）；
 *  只能在 drop 处理器内同步调用（dataTransfer 生命周期所限），返回的 entry 可异步遍历 */
export function droppedEntries(e: DragEvent): FileSystemEntry[] {
  return [...(e.dataTransfer?.items ?? [])].map((item) => item.webkitGetAsEntry()).filter((entry): entry is FileSystemEntry => entry !== null);
}

// 同一张画布用于等待原件期间的浮层和系统拖动图标，不再请求媒体。
export function dragPreview(image: HTMLImageElement | null, count: number) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  canvas.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;z-index:2147483647;opacity:.88';
  const ctx = canvas.getContext('2d')!;
  if (image?.naturalWidth && image.naturalHeight) {
    const scale = 88 / Math.max(image.naturalWidth, image.naturalHeight);
    const width = image.naturalWidth * scale,
      height = image.naturalHeight * scale;
    ctx.drawImage(image, (96 - width) / 2, (96 - height) / 2, width, height);
  } else {
    ctx.fillStyle = '#475569';
    ctx.fillRect(14, 22, 68, 52);
    ctx.strokeStyle = 'white';
    ctx.lineWidth = 3;
    ctx.strokeRect(24, 32, 48, 32);
    ctx.beginPath();
    ctx.moveTo(24, 58);
    ctx.lineTo(39, 44);
    ctx.lineTo(58, 64);
    ctx.stroke();
  }
  if (count > 1) {
    ctx.fillStyle = '#2563eb';
    ctx.beginPath();
    ctx.arc(77, 18, 17, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = 'white';
    ctx.font = 'bold 14px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(String(count), 77, 23, 28);
  }
  return canvas;
}
