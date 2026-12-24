import type { ThumbnailSize } from '@/shared/api/endpoints';

/**
 * 按卡片最长边实际显示的设备像素（CSS px × DPR）选择现有 512/1024 档。
 * 网格卡片保持图片比例，最长边即卡片宽/高较大者；0 × 0 等未知尺寸按 512 兜底。
 */
export function thumbnailSizeFor(width: number, height: number, dpr = 1): ThumbnailSize {
  const devicePixels = Math.max(width, height) * Math.max(1, dpr);
  return devicePixels > 512 ? 1024 : 512;
}
