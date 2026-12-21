import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findFolder,
  folderEntries,
  recentFolders,
  searchFolderEntries,
  visibleFolderEntries,
} from '../lib/folders.ts';

function folder(name, path = name, children = []) {
  return { name, path, children, count: 0, modification_time: 0 };
}

function fixture() {
  const winter = folder('冬季', '灵感/冬季');
  const sameName = folder('冬季', '归档/冬季');
  const inspiration = folder('灵感', '灵感', [winter, folder('2026', '灵感/2026', [folder('海报', '灵感/2026/海报')])]);
  const archive = folder('归档', '归档', [sameName]);
  return folder('根目录', '', [inspiration, archive, folder('未使用')]);
}

test('folderEntries 按深度优先返回名称、父级和层级', () => {
  const entries = folderEntries(fixture());
  assert.deepEqual(
    entries.map(({ node, depth }) => [node.path, depth]),
    [
      ['灵感', 0],
      ['灵感/冬季', 1],
      ['灵感/2026', 1],
      ['灵感/2026/海报', 2],
      ['归档', 0],
      ['归档/冬季', 1],
      ['未使用', 0],
    ],
  );
  assert.equal(entries[2].parent?.name, '灵感');
  assert.equal(entries[0].parent, null);
});

test('recentFolders 跨层级按时间排序，忽略已删除目录并限制数量', () => {
  const usage = {
    未使用: 10,
    '灵感/2026/海报': 40,
    '归档/冬季': 30,
    灵感: 20,
    已删除: 50,
  };
  assert.deepEqual(
    recentFolders(fixture(), usage).map((node) => node.path),
    ['灵感/2026/海报', '归档/冬季', '灵感', '未使用'],
  );
  assert.deepEqual(
    recentFolders(fixture(), usage, 2).map((node) => node.path),
    ['灵感/2026/海报', '归档/冬季'],
  );
});

test('visibleFolderEntries 折叠时保留节点自身并隐藏全部后代', () => {
  const entries = visibleFolderEntries(fixture(), new Set(['灵感']));
  assert.deepEqual(
    entries.map(({ node }) => node.path),
    ['灵感', '归档', '归档/冬季', '未使用'],
  );
});

test('searchFolderEntries 按当前名称搜索，不把完整路径当作显示文本', () => {
  assert.deepEqual(
    searchFolderEntries(fixture(), ' 冬季 ').map(({ node, parent }) => [node.name, parent?.name]),
    [
      ['冬季', '灵感'],
      ['冬季', '归档'],
    ],
  );
  assert.deepEqual(searchFolderEntries(fixture(), 'HAOKU').map(({ node }) => node.path), []);
  assert.deepEqual(searchFolderEntries(fixture(), '灵感/2026').map(({ node }) => node.path), []);
});

test('findFolder 用于选中项显示短名称', () => {
  const root = fixture();
  assert.equal(findFolder(root, '归档/冬季')?.name, '冬季');
  assert.equal(findFolder(root, '不存在'), undefined);
});
