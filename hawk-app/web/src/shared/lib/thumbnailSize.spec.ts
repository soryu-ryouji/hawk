import { describe, expect, it } from 'vitest';
import { thumbnailSizeFor } from './thumbnailSize';

describe('thumbnailSizeFor', () => {
  it('按最长边 CSS 像素 × DPR 在 512/1024 两档间选择', () => {
    expect(thumbnailSizeFor(160, 120, 1)).toBe(512);
    expect(thumbnailSizeFor(160, 120, 2)).toBe(512);
    // 300 CSS px × 2 DPR = 600 设备像素 > 512，需要 1024 档。
    expect(thumbnailSizeFor(300, 160, 2)).toBe(1024);
    expect(thumbnailSizeFor(600, 400, 1)).toBe(1024);
  });

  it('竖图用高度作为最长边，边界值 512 仍用 512 档', () => {
    expect(thumbnailSizeFor(120, 300, 2)).toBe(1024);
    expect(thumbnailSizeFor(512, 300, 1)).toBe(512);
    expect(thumbnailSizeFor(513, 300, 1)).toBe(1024);
  });

  it('未知尺寸或非法 DPR 时退回 512', () => {
    expect(thumbnailSizeFor(0, 0, 2)).toBe(512);
    expect(thumbnailSizeFor(300, 160, 0)).toBe(512);
  });
});
