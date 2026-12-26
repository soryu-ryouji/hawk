// layoutRows 齐行布局算法的单元测试：正常装行、fitH 硬顶（全景宽行）、末行规则、
// 行高夹紧上限、0×0 骨架兜底、空骨架。数学必须与 ItemGrid 虚拟渲染的槽位逐位一致。
import { describe, expect, it } from 'vitest';
import { CARD_META_H, GRID_GAP, layoutRows, type SkeletonLike } from './layout';

const sk = (items: Array<[string, number, number]>): SkeletonLike[] => items.map(([id, width, height]) => ({ id, width, height, star: 0 }));

/** 行内图片总宽 + 间隙（行宽占用校验用） */
const rowWidth = (row: ReturnType<typeof layoutRows>[number]) => row.cells.reduce((sum, c) => sum + c.width, 0) + (row.cells.length - 1) * GRID_GAP;

describe('layoutRows', () => {
  it('空骨架返回空布局', () => {
    expect(layoutRows([], 800, 160)).toEqual([]);
  });

  it('单行单图：末行保持目标高，行高含 meta', () => {
    const rows = layoutRows(sk([['a', 400, 300]]), 800, 160);
    expect(rows).toHaveLength(1);
    expect(rows[0].cells[0]).toEqual({ id: 'a', width: 213, height: 160, star: 0 });
    expect(rows[0].height).toBe(160 + CARD_META_H);
    expect(rows[0].startIdx).toBe(0);
    expect(rows[0].endIdx).toBe(1);
    expect(rows[0].y).toBe(0);
  });

  it('正常装行：累计超出容器宽即切行，非末行按容器宽反推', () => {
    // 4 张 400×300（ratio 4/3），容器 800、目标高 160：
    // 3 张累计 4×160 + 2×10 = 660 ≤ 800 同装一行；第 4 张 (4+4/3)×160 + 3×10 = 883 > 800 切行
    const rows = layoutRows(
      sk([
        ['a', 400, 300],
        ['b', 400, 300],
        ['c', 400, 300],
        ['d', 400, 300],
      ]),
      800,
      160,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].cells.map((c) => c.id)).toEqual(['a', 'b', 'c']);
    expect(rows[1].cells.map((c) => c.id)).toEqual(['d']);
    expect(rows[0].startIdx).toBe(0);
    expect(rows[0].endIdx).toBe(3);
    expect(rows[1].startIdx).toBe(3);
    expect(rows[1].endIdx).toBe(4);
    // 非末行 fitH = (800-20)/4 = 195（未触发夹紧）
    expect(rows[0].cells[0].height).toBe(195);
    expect(rows[0].cells[0].width).toBe(Math.round(195 * (4 / 3)));
    // 行宽 = 3×260 + 2×10 = 800，恰好填满容器
    expect(rowWidth(rows[0])).toBe(800);
    // 末行保持目标高
    expect(rows[1].cells[0].height).toBe(160);
    // 行 y 由上一行行高 + 行距推进
    expect(rows[1].y).toBe(rows[0].height + GRID_GAP);
  });

  it('行宽绝不超出容器（每行校验）', () => {
    const items: Array<[string, number, number]> = Array.from({ length: 30 }, (_, i) => [`i${i}`, 200 + ((i * 137) % 800), 200]);
    const rows = layoutRows(sk(items), 760, 160);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(rowWidth(row)).toBeLessThanOrEqual(760);
    }
  });

  it('逐格取整的累计误差不越界：连续宽度扫描下行宽始终 ≤ 容器', () => {
    // 逐格四舍五入最多累计 (n-1)/2 px，宽 1157、目标高 120 时曾溢 2px。横向溢出会让
    // overflow-y:auto 的网格冒横向滚动条，滚动条占高 → ResizeObserver 报视口变矮 →
    // 虚拟渲染换行 → 横向滚动条消失/重现，同一帧反复触发（浏览器报 ResizeObserver loop）。
    const dims: Array<[number, number]> = [
      [1366, 2048],
      [500, 750],
      [2000, 3000],
      [800, 600],
      [1200, 500],
      [700, 1000],
      [1000, 2000],
      [1600, 900],
      [640, 480],
      [1080, 1920],
    ];
    const items: Array<[string, number, number]> = Array.from({ length: 80 }, (_, i) => {
      const [w, h] = dims[i % dims.length];
      return [`i${i}`, w, h];
    });
    let overflow: { width: number; targetH: number; row: number; actual: number } | null = null;
    for (let width = 600; width <= 1200 && !overflow; width++) {
      for (const targetH of [120, 160, 240]) {
        const rows = layoutRows(sk(items), width, targetH);
        const bad = rows.findIndex((row) => rowWidth(row) > width);
        if (bad >= 0) {
          overflow = { width, targetH, row: bad, actual: rowWidth(rows[bad]) };
          break;
        }
      }
    }
    expect(overflow).toBeNull();
  });

  it('全景图宽行 fitH 硬顶：末行单图也不得超出容器', () => {
    // 5000×1000 全景，容器 300：fitH = 300/5 = 60，远小于目标高 160
    const rows = layoutRows(sk([['pano', 5000, 1000]]), 300, 160);
    expect(rows).toHaveLength(1);
    expect(rows[0].cells[0].height).toBe(60);
    expect(rows[0].cells[0].width).toBe(300);
  });

  it('非末行夹紧上限 1.75×：fitH 过大时按上限行高', () => {
    // 10 张窄条后接超宽图，合并后行高太低，仍应分行。
    // fitH = (800-90)/1.8 = 394 → 夹到 1.75×160 = 280
    const items: Array<[string, number, number]> = [...Array.from({ length: 10 }, (_, i) => [`s${i}`, 18, 100] as [string, number, number]), ['w', 4500, 1000]];
    const rows = layoutRows(sk(items), 800, 160);
    expect(rows).toHaveLength(2);
    expect(rows[0].cells).toHaveLength(10);
    expect(rows[0].cells[0].height).toBe(280);
    expect(rows[0].cells[0].width).toBe(Math.round(280 * 0.18));
    // 末行宽图保持目标高。
    expect(rows[1].cells[0].height).toBe(160);
  });

  it('混合横竖图避免单张撑得过高，等大网格末行保留空位', () => {
    const items = sk([
      ['a', 240, 100],
      ['b', 240, 100],
      ['c', 100, 240],
    ]);
    const rows = layoutRows(items, 750, 160);
    expect(rows[0].cells.map((c) => c.id)).toEqual(['a', 'b']);
    expect(rows[0].cells[0].height).toBe(154);
    const grid = layoutRows(items, 330, 160, { square: true });
    expect(grid.map((r) => [r.startIdx, r.endIdx])).toEqual([
      [0, 2],
      [2, 3],
    ]);
    expect(grid.flatMap((r) => r.cells).every((c) => c.width === 160 && c.height === 160)).toBe(true);
    expect(grid[1].y).toBe(160 + CARD_META_H + GRID_GAP);
  });

  it('0×0 骨架按 1:1 兜底（宽高未就绪）', () => {
    const rows = layoutRows(sk([['z', 0, 0]]), 800, 160);
    expect(rows[0].cells[0].height).toBe(160);
    expect(rows[0].cells[0].width).toBe(160);
  });

  it('行高下限 1px（极端 fitH 不产出 0 高行）', () => {
    // 容器极窄：fitH 夹紧后仍为正，但 h 至少 1
    const rows = layoutRows(sk([['a', 1, 100]]), 5, 160);
    expect(rows[0].cells[0].height).toBeGreaterThanOrEqual(1);
  });

  it('star 透传到单元格（★ 角标）', () => {
    const rows = layoutRows([{ id: 'a', width: 400, height: 300, star: 3 }], 800, 160);
    expect(rows[0].cells[0].star).toBe(3);
  });

  it('视频类型与骨架时长透传到占位单元格', () => {
    const rows = layoutRows([{ id: 'v', width: 400, height: 300, star: 0, resourceKind: 'video', durationMs: 65_000 }], 800, 160);
    expect(rows[0].cells[0].resourceKind).toBe('video');
    expect(rows[0].cells[0].durationMs).toBe(65_000);
  });
});
