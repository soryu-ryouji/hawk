// 缓存父目录的路径规则与搬迁原语（纯函数/纯 fs，不引 electron；vitest 覆盖）。
// 与 hawk-daemon 的 internal/library/paths.go 对齐：默认 <系统缓存>/hawk/cache，库子目录 <库名>_<哈希16位> 拼接其下。
import fs from 'node:fs';
import path from 'node:path';

/** 统一分隔符并去尾斜杠（存储与拼接用；不改变大小写） */
export function normalizeSlashes(p: string): string {
  return path.posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, '');
}

/** 包含关系比较键（win32/darwin 默认大小写不敏感） */
export function pathKey(p: string, platform: string): string {
  const n = normalizeSlashes(p);
  return platform === 'linux' ? n : n.toLowerCase();
}

/** 平台默认缓存父目录（<系统缓存>/hawk/cache，与 daemon 的 default_cache_parent 对齐） */
export function defaultCacheParent(platform: string, env: NodeJS.ProcessEnv): string {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || `${env.USERPROFILE || ''}/AppData/Local`;
    return `${normalizeSlashes(base)}/hawk/cache`;
  }
  if (platform === 'darwin') {
    return `${normalizeSlashes(env.HOME || '')}/Library/Application Support/hawk/cache`;
  }
  return `${normalizeSlashes(env.XDG_DATA_HOME || `${env.HOME || ''}/.local/share`)}/hawk/cache`;
}

/** 新缓存父目录校验：返回错误文案或 null（合法）。
 *  只拦「缓存在库内」（必然污染索引）；「库在缓存父目录内」无害（拼接的库子目录与库同级），
 *  与 daemon 的 cache_location_error（拼接后判定）语义对齐 */
export function validateCacheParent(newParent: string, currentParent: string, libraryRoot: string | null, platform: string): string | null {
  const target = normalizeSlashes(newParent.trim());
  if (!target || target === '.') {
    return '请选择缓存目录';
  }
  const oldPath = pathKey(currentParent, platform);
  const newPath = pathKey(target, platform);
  if (oldPath === newPath) return '新目录与当前缓存目录相同';
  if (newPath.startsWith(oldPath + '/') || oldPath.startsWith(newPath + '/')) return '新旧缓存目录不能互相嵌套';
  if (libraryRoot) {
    const rk = pathKey(libraryRoot, platform);
    if (newPath === rk || newPath.startsWith(rk + '/')) {
      return '缓存目录不能位于素材库内';
    }
  }
  return null;
}

/** 仅迁移 daemon 的库缓存。配置替换成功前不删除旧目录。 */
export function migrateDir(from: string, to: string, progress: (processed: number, total: number) => void, commit: () => void): void {
  fs.mkdirSync(to, { recursive: true });
  // 等待 daemon 退出期间目标可能已被写入，也可能经目录链接指回旧位置。
  if (fs.readdirSync(to).length) throw new Error('目标目录非空');
  if (!fs.existsSync(from)) {
    commit();
    return;
  }
  const invalid = validateCacheParent(fs.realpathSync(to), fs.realpathSync(from), null, process.platform);
  if (invalid) throw new Error(invalid);
  const entries = fs.readdirSync(from, { withFileTypes: true }).filter((entry) => {
    if (!entry.isDirectory() || !/_[a-f0-9]{16}$/.test(entry.name)) return false;
    const source = path.join(from, entry.name);
    return fs.lstatSync(path.join(source, 'thumbnails'), { throwIfNoEntry: false })?.isDirectory() && !fs.existsSync(path.join(source, '.hawk'));
  });
  const created: string[] = [];
  try {
    progress(0, entries.length);
    for (const entry of entries) {
      const destination = path.join(to, entry.name);
      fs.mkdirSync(destination);
      created.push(destination);
      const source = path.join(from, entry.name);
      for (const file of fs.readdirSync(source)) {
        fs.cpSync(path.join(source, file), path.join(destination, file), { recursive: true, force: false, errorOnExist: true });
      }
      progress(created.length, entries.length);
    }
    commit();
  } catch (error) {
    for (const dir of created) removeCache(dir);
    throw error;
  }
  // 旧目录清理失败不能触发回滚或删除已提交的新副本。
  for (const entry of entries) removeCache(path.join(from, entry.name));
}

function removeCache(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    console.warn('缓存目录未能清理', error);
  }
}
