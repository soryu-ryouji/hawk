// 缓存父目录迁移（整体搬迁：先复制后删除）：停 server 解除文件锁 → 逐库子目录复制 →
// 原子替换配置 → 清理旧缓存 → 重启 server。复制或配置写入失败时保留旧目录。
import fs from 'node:fs';
import { getLibraryRoot, readConfig, writeConfig } from './app-config';
import { defaultCacheParent, migrateDir, normalizeSlashes, validateCacheParent } from './cache-path';
import { getMainWindow } from './window';
import { lifecycleState, stopServerAndWait } from './daemon-lifecycle';
import { openLibraryAt } from './library-session';
import { IPC } from './ipc-contract';

/** 当前缓存父目录（未配置时为系统默认） */
export function currentCacheParent(): { current: string; isDefault: boolean } {
  const configured = readConfig().cacheParent;
  return configured ? { current: configured, isDefault: false } : { current: defaultCacheParent(process.platform, process.env), isDefault: true };
}

/** 迁移缓存父目录：返回 null 表示成功；返回错误文案表示失败（配置未切换，server 已按原路径重启） */
export async function changeCacheParent(newParent: string): Promise<string | null> {
  const libRoot = getLibraryRoot();
  if (!libRoot) {
    return '当前未打开素材库';
  }
  const { current } = currentCacheParent();
  const target = normalizeSlashes(newParent.trim());
  const invalid = validateCacheParent(target, current, libRoot, process.platform);
  if (invalid) {
    return invalid;
  }
  try {
    if (fs.existsSync(target) && fs.readdirSync(target).length > 0) return '目标目录非空，请选择空目录或不存在的目录';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }

  const stopping = stopServerAndWait();
  const generation = lifecycleState.snapshot().generation;
  try {
    await stopping;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (!lifecycleState.isCurrent(generation)) return '缓存迁移已取消';

  // 启动屏进度：migrate 伪帧（daemon 未运行，由主进程代发）
  const progress = (processed: number, total: number) => getMainWindow()?.webContents.send(IPC.serverProgress, { phase: 'migrate', processed, total });

  let failure: string | null = null;
  try {
    migrateDir(current, target, progress, () => writeConfig({ cacheParent: target }));
  } catch (error) {
    failure = '迁移失败: ' + (error instanceof Error ? error.message : String(error));
  }
  try {
    await openLibraryAt(libRoot);
  } catch (error) {
    return [failure, error instanceof Error ? error.message : String(error)].filter(Boolean).join('；');
  }
  return failure;
}
