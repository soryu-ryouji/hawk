// 原文件保存：Web 直接导航到带下载文件名的原文件 URL，由浏览器流式写盘；
// 远程 Electron 由主进程弹系统另存为并流式写盘。两条路径都不整读 Blob。
import { api } from '@/shared/api/endpoints';
import { unlockQueryValue } from '@/shared/api/client';
import { hasShell, shell } from '@/shared/lib/platform';
import type { Item } from '@/shared/types';

export type SaveItemResult = 'saved' | 'cancelled';

export async function saveItemToDisk(item: Item): Promise<SaveItemResult> {
  const filename = `${item.name}.${item.ext}`;
  if (hasShell) {
    return shell.saveFile({ id: item.id, path: item.path, filename, unlock: unlockQueryValue() ?? undefined });
  }

  const a = document.createElement('a');
  a.href = api.fileUrl(item.id, item.path);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  return 'saved';
}
