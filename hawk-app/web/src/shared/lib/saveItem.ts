// 原文件保存：Web 直接导航到带下载文件名的原文件 URL，由浏览器流式写盘；
// 远程 Electron 由主进程弹系统另存为并流式写盘。两条路径都不整读 Blob。
import { api } from '@/shared/api/endpoints';
import { unlockQueryValue } from '@/shared/api/client';
import { hasShell, shell } from '@/shared/lib/platform';
import type { Item } from '@/shared/types';

export type SaveItemResult = 'requested' | 'saved' | 'cancelled';

export async function saveItemToDisk(item: Pick<Item, 'id' | 'path' | 'size'>): Promise<SaveItemResult> {
  const filename = item.path.slice(item.path.lastIndexOf('/') + 1);
  if (hasShell) {
    return shell.saveFile({ id: item.id, path: item.path, size: item.size, filename, unlock: unlockQueryValue() ?? undefined });
  }

  const a = document.createElement('a');
  a.href = api.fileUrl(item.id, item.path);
  a.download = filename;
  document.body.append(a);
  try {
    a.click();
    // 浏览器不反馈下载是否完成，不能把点击当成落盘成功。
    return 'requested';
  } finally {
    a.remove();
  }
}
