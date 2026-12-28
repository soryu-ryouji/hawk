import type { FolderNode } from './api';

export interface FolderView {
  key: string;
  targetLabel: string;
  folders: FolderNode;
  recent: Pick<FolderNode, 'name' | 'path'>[];
}

export interface FolderEntry {
  node: FolderNode;
  parent: FolderNode | null;
  depth: number;
}

/** 不传展开集合时遍历全部目录，传入集合时只进入用户已展开的分支。 */
export function folderEntries(root: FolderNode, expanded?: ReadonlySet<string>): FolderEntry[] {
  const entries: FolderEntry[] = [];
  function visit(nodes: FolderNode[], parent: FolderNode | null, depth: number) {
    for (const node of nodes) {
      entries.push({ node, parent, depth });
      if (!expanded || expanded.has(node.path)) visit(node.children, node, depth + 1);
    }
  }
  visit(root.children, null, 0);
  return entries;
}

/** 只保留仍处于目录树中的使用记录，按最近保存时间排序。 */
export function recentFolders(root: FolderNode, usage: Record<string, number>, limit = 16): FolderView['recent'] {
  return folderEntries(root)
    .filter(({ node }) => (usage[node.path] ?? 0) > 0)
    .sort((a, b) => (usage[b.node.path] ?? 0) - (usage[a.node.path] ?? 0))
    .slice(0, limit)
    // 最近项也会随快照传给网页脚本，避免重复传输整棵子树。
    .map(({ node }) => ({ name: node.name, path: node.path }));
}

export function searchFolderEntries(entries: FolderEntry[], keyword: string): FolderEntry[] {
  const query = keyword.trim().replaceAll('\\', '/').toLowerCase();
  if (!query) return [];
  const words = query.split(/\s+/);
  return entries.filter(({ node }) => {
    const path = node.path.toLowerCase();
    const nameStart = path.lastIndexOf('/') + 1;
    // 至少一个词命中当前名称，避免搜索父目录时把所有后代也列出来。末尾 / 列出直接子目录。
    return words.every((word) => path.includes(word)) && words.some((word) => path.lastIndexOf(word) + word.length >= nameStart);
  });
}

export function findFolder(root: FolderNode, path: string): FolderNode | undefined {
  return folderEntries(root).find(({ node }) => node.path === path)?.node;
}
