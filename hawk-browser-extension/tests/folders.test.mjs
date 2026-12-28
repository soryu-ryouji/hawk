import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findFolder,
  folderEntries,
  recentFolders,
  searchFolderEntries,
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
    recentFolders(fixture(), usage, 2),
    [{ name: '海报', path: '灵感/2026/海报' }, { name: '冬季', path: '归档/冬季' }],
  );
});

test('目录树默认只展示顶层，仅访问展开分支，收起祖先时隐藏后代', () => {
  const paths = (...expanded) => folderEntries(fixture(), new Set(expanded)).map(({ node }) => node.path);
  assert.deepEqual(paths(), ['灵感', '归档', '未使用']);
  assert.deepEqual(paths('归档', '灵感/2026'), ['灵感', '归档', '归档/冬季', '未使用']);
  assert.deepEqual(paths('灵感'), ['灵感', '灵感/冬季', '灵感/2026', '归档', '未使用']);
  assert.deepEqual(paths('灵感', '灵感/2026').slice(2, 4), ['灵感/2026', '灵感/2026/海报']);
});

test('同名结果保留父目录，单独搜索父目录不会列出全部后代', () => {
  const entries = folderEntries(fixture());
  assert.deepEqual(
    searchFolderEntries(entries, ' 冬季 ').map(({ node, parent }) => [node.name, parent?.name]),
    [
      ['冬季', '灵感'],
      ['冬季', '归档'],
    ],
  );
  assert.deepEqual(searchFolderEntries(entries, '灵感').map(({ node }) => node.path), ['灵感']);
  assert.deepEqual(searchFolderEntries(entries, '灵感/2026').map(({ node }) => node.path), ['灵感/2026']);
  assert.deepEqual(searchFolderEntries(entries, '灵感/').map(({ node }) => node.path), ['灵感/冬季', '灵感/2026']);
});

test('路径搜索支持多词、大小写和 Windows 路径分隔符', () => {
  const root = fixture();
  root.children.push(folder('Design', 'Design', [folder('冬季', 'Design/冬季')]));
  const entries = folderEntries(root);
  const paths = (keyword) => searchFolderEntries(entries, keyword).map(({ node }) => node.path);
  assert.deepEqual(paths(' 灵感   海报 '), ['灵感/2026/海报']);
  assert.deepEqual(paths('冬季 归档'), ['归档/冬季']);
  assert.deepEqual(paths('design\\冬季'), ['Design/冬季']);
  assert.deepEqual(paths('灵感/不存在'), []);
  assert.deepEqual(paths('  '), []);
});

test('findFolder 用于选中项显示短名称', () => {
  const root = fixture();
  assert.equal(findFolder(root, '归档/冬季')?.name, '冬季');
  assert.equal(findFolder(root, '不存在'), undefined);
});
