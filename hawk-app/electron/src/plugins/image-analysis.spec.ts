import { expect, it } from 'vitest';
import { VectorIndex } from './vectors';
import { windows } from './image-analysis';
it('大图沿长边裁剪，避免越界和多次编码小图', () => {
  expect(windows(320, 240)).toEqual([]);
  for (const [w, h] of [
    [1024, 610],
    [768, 768],
    [224, 1024],
    [1024, 256],
  ]) {
    const boxes = windows(w, h);
    expect(boxes.length).toBeGreaterThan(1);
    for (const box of boxes) {
      expect(box.width).toEqual(box.height);
      expect(box.top + box.height).toBeLessThanOrEqual(h);
      expect(box.left + box.width).toBeLessThanOrEqual(w);
    }
  }
});
it('文字和局部特征独立补算，参考图仅用视觉，移出索引后不保留附加记录', () => {
  const db = new VectorIndex(':memory:', { ocr: true, regions: true });
  try {
    const q = Float32Array.of(1, 0);
    const rows = [
      { id: 'a', path: 'a.png' },
      { id: 'b', path: 'b.png' },
    ];
    for (const { id } of rows) db.put(id, Float32Array.of(0, 1));
    db.saveAnalysis('a', '连接密钥', null);
    db.saveAnalysis('b', '', Buffer.from(q.buffer));
    expect(db.pendingAnalysis()).toEqual([{ id: 'a', ocr: false, regions: true }]);
    db.saveAnalysis('a', null, Buffer.alloc(0));
    expect(db.pendingAnalysis()).toEqual([]);
    expect(db.rank(rows, q, { text: '连接密钥' })).toContain('a');
    expect(db.rank(rows, q)).toEqual(['b']);
    expect(db.rank([rows[0]], q)).toEqual([]);
    db.reconcile(new Set(['b']));
    db.put('a', q);
    expect(db.pendingAnalysis()).toEqual([{ id: 'a', ocr: true, regions: true }]);
  } finally {
    db.close();
  }
});
