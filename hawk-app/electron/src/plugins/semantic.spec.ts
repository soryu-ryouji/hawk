import { expect, it, vi } from 'vitest';
import { SemanticIndex } from './semantic';
import { VectorIndex } from './vectors';

it('分字段去重，备注、文件名或范围变动后不沿用旧位置的语义得分', async () => {
  const embed = vi.fn(async (s: string) => (['暮色', 'sunset', '日落'].includes(s) ? Float32Array.of(1, 0) : Float32Array.of(0, 1)));
  const index = new SemanticIndex(':memory:', embed);
  const items = [
    { id: 'a', path: '海边/暮色.jpg', search_text: '水彩' },
    { id: 'a', path: '其他/a.png', search_text: '水彩' },
    { id: 'b', path: 'b.png', search_text: '水彩\nsunset' },
  ];
  try {
    await index.sync(items, () => {});
    expect(embed).toHaveBeenCalledTimes(7);
    await index.sync(items, () => {});
    expect(embed).toHaveBeenCalledTimes(7);
    expect([...(await index.scores(items, '日落')).keys()].sort()).toEqual(['a', 'b']);
    expect((await index.scores(items.slice(1), '日落')).has('a')).toBe(false);
    const changed = [
      { id: 'b', path: 'b.png', search_text: '水彩' },
      { id: 'c', path: 'c.jpg', search_text: 'sunset' },
    ];
    expect([...(await index.scores(changed, '日落')).keys()]).toEqual(['c']);
    await index.sync([], () => {});
    embed.mockClear();
    await index.sync(items, () => {});
    expect(embed).toHaveBeenCalledTimes(7);
  } finally {
    index.close();
  }
});
it('批量整理后立即补算并复用新增短语，范围查询不清理其他向量', async () => {
  const embed = vi.fn(async (s: string) => (['台湾夜市', 'a night market in Taiwan'].includes(s) ? Float32Array.of(1, 0) : Float32Array.of(0, 1)));
  const index = new SemanticIndex(':memory:', embed);
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    path: 'image' + i + '.jpg',
    search_text: i === 11 ? 'a night market in Taiwan' : '标签' + i,
  }));
  try {
    expect([...(await index.scores(items, '台湾夜市')).keys()]).toEqual(['11']);
    embed.mockClear();
    await index.scores(items.slice(0, 1), '台湾夜市');
    expect([...(await index.scores(items, '台湾夜市')).keys()]).toEqual(['11']);
    expect(embed).toHaveBeenCalledTimes(2);
  } finally {
    index.close();
  }
});
it('强语义可以单独召回，弱语义、库外命中和以图搜图互不干扰', () => {
  const index = new VectorIndex(':memory:');
  try {
    const items = ['literal', 'description', 'weak', 'visual'].map((id) => ({ id, path: id + '.png' }));
    const semantic = new Map([
      ['description', 0.88],
      ['weak', 0.55],
      ['other', 1],
    ]);
    const query = Float32Array.of(1, 0);
    index.put('visual', Float32Array.of(0.17, 0.99));
    expect(index.rank(items, query, { text: 'literal', semantic })).toEqual(['literal', 'description', 'visual']);
    expect(index.rank(items, query, { semantic })).toEqual([]);
    expect(index.rank(items, query, { text: 'literal' })).toEqual(['literal', 'visual']);
  } finally {
    index.close();
  }
});
