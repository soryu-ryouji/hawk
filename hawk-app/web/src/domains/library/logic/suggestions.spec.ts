import { expect, it } from 'vitest';
import { suggestionPatch } from './suggestions';

const initial = { name: '原名', tags: ['摄影'], categories: ['参考'], annotation: '作者笔记' };
const suggestion = { name: '窗边', description: '夕阳照进房间', tags: ['摄影', '夕阳', ' 夕阳 '], category: '室内' };
it('仅追加用户勾选的建议，重复应用不会重复写入', () => {
  const fields = { description: true, tags: true, category: false, name: false };
  const patch = suggestionPatch(initial, suggestion, fields);
  expect(patch).toEqual({ annotation: '作者笔记\n夕阳照进房间', tags: ['摄影', '夕阳'] });
  expect(suggestionPatch({ ...initial, ...patch }, suggestion, fields)).toEqual({});
});
it('重命名和分类需要明确选择，空白建议不会清空原始数据', () => {
  const fields = { description: false, tags: false, category: true, name: true };
  expect(suggestionPatch(initial, suggestion, fields)).toEqual({ name: '窗边', categories: ['参考', '室内'] });
  expect(suggestionPatch(initial, { ...suggestion, name: '  ', category: '' }, fields)).toEqual({});
});
