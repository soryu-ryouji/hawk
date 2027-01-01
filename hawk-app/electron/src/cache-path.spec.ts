// 缓存父目录路径规则：分隔符归一、大小写敏感性、默认父目录、包含校验、搬迁原语
import { mkdtempSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';
import { defaultCacheParent, migrateDir, normalizeSlashes, pathKey, validateCacheParent } from './cache-path';

describe('normalizeSlashes', () => {
  it('统一分隔符并去尾斜杠', () => {
    expect(normalizeSlashes('D:\\cache\\hawk\\')).toBe('D:/cache/hawk');
    expect(normalizeSlashes('/data/cache/')).toBe('/data/cache');
  });
});

describe('pathKey', () => {
  it('win32 大小写不敏感', () => {
    expect(pathKey('D:/Cache', 'win32')).toBe(pathKey('d:/cache/', 'win32'));
  });
  it('linux 大小写敏感', () => {
    expect(pathKey('/Data/Cache', 'linux')).not.toBe(pathKey('/data/cache', 'linux'));
  });
});

describe('defaultCacheParent', () => {
  it('win32 走 LOCALAPPDATA', () => {
    expect(defaultCacheParent('win32', { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' } as NodeJS.ProcessEnv)).toBe('C:/Users/u/AppData/Local/hawk/cache');
  });
  it('macOS / linux 平台路径', () => {
    expect(defaultCacheParent('darwin', { HOME: '/Users/u' } as NodeJS.ProcessEnv)).toBe('/Users/u/Library/Application Support/hawk/cache');
    expect(defaultCacheParent('linux', { HOME: '/home/u' } as NodeJS.ProcessEnv)).toBe('/home/u/.local/share/hawk/cache');
    expect(defaultCacheParent('linux', { XDG_DATA_HOME: '/xdg' } as NodeJS.ProcessEnv)).toBe('/xdg/hawk/cache');
  });
});

describe('validateCacheParent', () => {
  const current = 'C:/Users/u/AppData/Local/hawk/cache';

  it('合法路径返回 null', () => {
    expect(validateCacheParent('D:/hawk-cache', current, 'D:/Materials', 'win32')).toBeNull();
  });

  it('空值与当前目录相同被拒', () => {
    expect(validateCacheParent('  ', current, 'D:/Materials', 'win32')).toContain('请选择');
    expect(validateCacheParent(current + '/', current, 'D:/Materials', 'win32')).toContain('相同');
  });

  it('不允许新旧缓存目录互相嵌套', () => {
    expect(validateCacheParent(current + '/nested', current, null, 'win32')).toContain('嵌套');
    expect(validateCacheParent('C:/Users/u/AppData/Local/hawk', current, null, 'win32')).toContain('嵌套');
  });

  it('缓存落在库内被拒（含大小写与分隔符变体）', () => {
    expect(validateCacheParent('D:/Materials/.cache', current, 'D:/Materials', 'win32')).toContain('素材库内');
    expect(validateCacheParent('d:/materials\\cache', current, 'D:/Materials', 'win32')).toContain('素材库内');
  });

  it('库在缓存父目录内合法（拼接的库子目录与库同级，无包含）', () => {
    expect(validateCacheParent('D:/', current, 'D:/Materials', 'win32')).toBeNull();
  });

  it('linux 下大小写不同的同名路径不判包含', () => {
    expect(validateCacheParent('/data/Materials/cache', '/cache', '/data/materials', 'linux')).toBeNull();
  });
});

// 搬迁原语用真实临时目录（系统 tmp）验证：复制完整性、先复制后删除、半成品清理
const tmpRoots: string[] = [];
function tmpRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hawk-cache-test-'));
  tmpRoots.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpRoots.length) {
    rmSync(tmpRoots.pop()!, { recursive: true, force: true });
  }
});

function seedLibraryCache(parent: string, name: string, files: Record<string, string>): void {
  const dir = path.join(parent, name);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

describe('migrateDir', () => {
  it('写配置失败时旧缓存和无关文件均保持原样', () => {
    const base = tmpRoot(),
      from = path.join(base, 'old'),
      to = path.join(base, 'new');
    const name = 'lib_0123456789abcdef';
    seedLibraryCache(from, name, { 'thumbnails/one.webp': 'photo' });
    expect(() =>
      migrateDir(
        from,
        to,
        () => {},
        () => {
          throw new Error('config full');
        },
      ),
    ).toThrow('config full');
    expect(readFileSync(path.join(from, name, 'thumbnails/one.webp'), 'utf8')).toBe('photo');
    expect(readdirSync(to)).toEqual([]);
  });

  it('从停机到复制期间目标变为非空时不覆盖或清空目录', () => {
    const base = tmpRoot(),
      from = path.join(base, 'old'),
      to = path.join(base, 'new');
    const name = 'lib_0123456789abcdef';
    seedLibraryCache(from, name, { 'thumbnails/one.webp': 'photo' });
    seedLibraryCache(to, 'notes', { 'note.txt': 'unrelated' });
    expect(() =>
      migrateDir(
        from,
        to,
        () => {},
        () => {},
      ),
    ).toThrow('非空');
    expect(readFileSync(path.join(from, name, 'thumbnails/one.webp'), 'utf8')).toBe('photo');
    expect(readFileSync(path.join(to, 'notes', 'note.txt'), 'utf8')).toBe('unrelated');
  });

  it('只迁移 daemon 命名的缓存，保留同级目录，配置生效后才移除源缓存', () => {
    const base = tmpRoot(),
      from = path.join(base, 'old'),
      to = path.join(base, 'new');
    const name = 'lib_0123456789abcdef';
    seedLibraryCache(from, name, { 'thumbnails/one.webp': 'photo' });
    seedLibraryCache(from, 'notes', { 'note.txt': 'unrelated' });
    let committed = false;
    migrateDir(
      from,
      to,
      () => {},
      () => {
        expect(existsSync(path.join(from, name))).toBe(true);
        expect(existsSync(path.join(to, name))).toBe(true);
        committed = true;
      },
    );
    expect(committed).toBe(true);
    expect(readdirSync(to)).toEqual([name]);
    expect(readdirSync(from)).toEqual(['notes']);
  });

  it('复制中断仅清除本次写入的目录', () => {
    const base = tmpRoot(),
      from = path.join(base, 'old'),
      to = path.join(base, 'new');
    const name = 'lib_0123456789abcdef';
    seedLibraryCache(from, name, { 'thumbnails/one.webp': 'photo' });
    expect(() =>
      migrateDir(
        from,
        to,
        (n) => {
          if (n === 1) {
            writeFileSync(path.join(to, 'keep.txt'), 'keep');
            throw new Error('interrupted');
          }
        },
        () => {},
      ),
    ).toThrow('interrupted');
    expect(readdirSync(to)).toEqual(['keep.txt']);
    expect(existsSync(path.join(from, name))).toBe(true);
  });

  it('逐子目录复制后删除旧内容，进度帧递增', () => {
    const base = tmpRoot();
    const from = path.join(base, 'old');
    const to = path.join(base, 'new');
    seedLibraryCache(from, 'lib_0123456789abcdef', { 'index.db': 'sqlite', 'thumbnails/x.webp': 'img' });
    seedLibraryCache(from, 'photo_abcdef0123456789', { 'thumbnails/test.webp': 'img2' });

    const frames: Array<[number, number]> = [];
    migrateDir(
      from,
      to,
      (p, t) => frames.push([p, t]),
      () => {},
    );

    expect(readFileSync(path.join(to, 'lib_0123456789abcdef/index.db'), 'utf8')).toBe('sqlite');
    expect(readFileSync(path.join(to, 'lib_0123456789abcdef/thumbnails/x.webp'), 'utf8')).toBe('img');
    expect(readFileSync(path.join(to, 'photo_abcdef0123456789/thumbnails/test.webp'), 'utf8')).toBe('img2');
    expect(readdirSync(from)).toEqual([]); // 旧内容已删
    expect(frames).toEqual([
      [0, 2],
      [1, 2],
      [2, 2],
    ]);
  });

  it('旧目录不存在时只建目标目录', () => {
    const base = tmpRoot();
    const to = path.join(base, 'new');
    let committed = false;
    migrateDir(
      path.join(base, 'nonexistent'),
      to,
      () => {},
      () => {
        committed = true;
      },
    );
    expect(committed).toBe(true);
    expect(existsSync(to)).toBe(true);
  });
});
