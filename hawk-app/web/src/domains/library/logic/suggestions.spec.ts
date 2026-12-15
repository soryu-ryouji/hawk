import { expect, it } from 'vitest';
import { suggestionPatch } from './suggestions';

const suggestion = { name: '窗边', description: '夕阳照进房间', tags: ['摄影', '夕阳', ' 夕阳 '], category: '室内' };
it('默认仅追加勾选的字段，不发送全量内容', () => {
  expect(suggestionPatch(suggestion, { description: true, tags: true, category: false, name: false })).toEqual({
    append_annotation: '夕阳照进房间',
    add_tags: ['摄影', '夕阳'],
  });
});
it('重命名和分类需要明确选择，空白建议不会清空原始数据', () => {
  const fields = { description: false, tags: false, category: true, name: true };
  expect(suggestionPatch(suggestion, fields)).toEqual({ name: '窗边', add_categories: ['室内'] });
  expect(suggestionPatch({ ...suggestion, name: '  ', category: '' }, fields)).toEqual({});
});
