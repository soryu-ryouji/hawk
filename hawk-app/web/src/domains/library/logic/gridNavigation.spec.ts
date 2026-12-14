// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { layoutRows, firstRowAt } from './layout';
import { moveGridSelection } from './useGridNav';
import { itemsInRect } from './useMarquee';

describe('网格行定位', () => {
  const cells = Array.from({ length: 600 }, (_, i) => ({ id: String(i), width: 100, height: 100, star: 0 }));
  const rows = layoutRows(cells, 320, 100);
  const y = rows[150].y;
  it('未选中时从可见行开始，左右键跨行，上下键保留视觉列', () => {
    expect(firstRowAt(rows, y)).toBe(150);
    expect(moveGridSelection(rows, -1, 0, 1, y)).toBe(450);
    expect(moveGridSelection(rows, 450, -1, 0, y)).toBe(449);
    expect(moveGridSelection(rows, 451, 0, 1, y)).toBe(454);
    expect(moveGridSelection(rows, 452, 0, -1, y)).toBe(449);
    expect(moveGridSelection(rows, 0, 0, -1, 0)).toBeUndefined();
  });
  it('跨屏框选只包含相交格，列间隙、行间隙不触发', () => {
    expect(itemsInRect(rows, { left: 100, right: 110, top: 0, bottom: y })).toEqual([]);
    expect(itemsInRect(rows, { left: 0, right: 320, top: y - 10, bottom: y })).toEqual([]);
    const selected = itemsInRect(rows, { left: 101, right: 220, top: 0, bottom: y + 1 });
    expect(selected).toHaveLength(151);
    expect(selected.at(-1)).toBe('451');
    expect(itemsInRect([], { left: 0, right: 100, top: 0, bottom: 100 })).toEqual([]);
  });
});
