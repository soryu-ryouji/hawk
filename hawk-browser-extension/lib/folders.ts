import type { FolderNode } from './api';

export interface FolderView {
  key: string;
  targetLabel: string;
  folders: FolderNode;
  recent: FolderNode[];
}

export interface FolderEntry {
  node: FolderNode;
  parent: FolderNode | null;
  depth: number;
}

/** 深度优先展开目录，根目录本身不作为可选文件夹返回。 */
export function folderEntries(root: FolderNode): FolderEntry[] {
  const entries: FolderEntry[] = [];
  function visit(nodes: FolderNode[], parent: FolderNode | null, depth: number) {
    for (const node of nodes) {
      entries.push({ node, parent, depth });
      visit(node.children, node, depth + 1);
    }
  }
  visit(root.children, null, 0);
  return entries;
}

/** 只保留仍处于目录树中的使用记录，按最近保存时间排序。 */
export function recentFolders(root: FolderNode, usage: Record<string, number>, limit = 16): FolderNode[] {
  return folderEntries(root)
    .filter(({ node }) => (usage[node.path] ?? 0) > 0)
    .sort((a, b) => (usage[b.node.path] ?? 0) - (usage[a.node.path] ?? 0))
    .slice(0, limit)
    .map(({ node }) => node);
}

/** 折叠节点自身仍可见，只隐藏后代。 */
export function visibleFolderEntries(root: FolderNode, collapsed: ReadonlySet<string>): FolderEntry[] {
  const entries: FolderEntry[] = [];
  function visit(nodes: FolderNode[], parent: FolderNode | null, depth: number) {
    for (const node of nodes) {
      entries.push({ node, parent, depth });
      if (!collapsed.has(node.path)) visit(node.children, node, depth + 1);
    }
  }
  visit(root.children, null, 0);
  return entries;
}

export function searchFolderEntries(root: FolderNode, keyword: string): FolderEntry[] {
  const query = keyword.trim().toLocaleLowerCase();
  if (!query) return [];
  return folderEntries(root).filter(({ node }) => node.name.toLocaleLowerCase().includes(query));
}

export function findFolder(root: FolderNode, path: string): FolderNode | undefined {
  return folderEntries(root).find(({ node }) => node.path === path)?.node;
}
