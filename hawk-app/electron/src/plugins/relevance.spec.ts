import { expect, it } from 'vitest';
import { englishHint, rerank, baseThresholds, textMatcher } from './relevance';
import { VectorIndex } from './vectors';
it('只扩展完整匹配的中文视觉短语，保留品牌和否定条件', () => {
  expect(englishHint('红色的圆形')).toBe('a red circle');
  expect(englishHint('极简风格 UI 设计')).toBe('a minimalist ui design');
  expect(englishHint('不是蓝色的海报')).toBeUndefined();
  expect(englishHint('海报 Ryouji 工作室')).toBeUndefined();
  expect(textMatcher('ＵＩ 设计')('活动/设计\nui')).toBe(0.9);
});
it('允许零命中，按查询的分数分布过滤长尾，限制 200 条', () => {
  const rows = (...scores: number[]) => scores.map((visual, i) => ({ visual, id: String(i), match: 0 }));
  expect(rerank(rows(0.08, 0.07, 0.05), 'text', baseThresholds)).toEqual([]);
  expect(rerank(rows(0.19, 0.18, 0.13, 0.11, 0.09), 'text', baseThresholds)).toEqual(['0', '1']);
  expect(rerank(rows(0.68, 0.63, 0.26), 'image', baseThresholds)).toEqual(['0', '1']);
  expect(rerank(rows(...Array(250).fill(0.18)), 'text', baseThresholds)).toHaveLength(200);
});
it('文字可召回尚未编码的素材，多个位置合并，忽略范围外的高分项', () => {
  const db = new VectorIndex(':memory:');
  try {
    db.put('other', Float32Array.of(1, 0));
    db.put('related', Float32Array.of(0.14, 0.99));
    const items = [
      { id: 'related', path: 'a.png' },
      { id: 'name', path: '海报/产品.jpg' },
      { id: 'tag', path: 'b.jpg', search_text: '海报\n春季' },
      { id: 'name', path: 'c.png' },
    ];
    expect(db.rank(items, Float32Array.of(1, 0), { text: '海报' })).toEqual(['name', 'tag', 'related']);
    expect(db.rank(items, Float32Array.of(1, 0))).toEqual([]);
  } finally {
    db.close();
  }
});
