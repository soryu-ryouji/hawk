import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('./paths', () => ({
  get CONFIG_DIR() {
    return state.dir;
  },
}));

beforeEach(() => {
  vi.resetModules();
  state.dir = fs.mkdtempSync(path.join(tmpdir(), 'hawk-config-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  if (state.dir) fs.rmSync(state.dir, { recursive: true, force: true });
});

it('提交配置时替换失败保留旧文件并清理临时文件', async () => {
  const { writeConfig, readConfig } = await import('./app-config');
  writeConfig({ libraryPath: 'original', cacheParent: 'old' });
  const file = path.join(state.dir, 'config.toml');
  const before = fs.readFileSync(file);
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
    throw new Error('locked');
  });
  expect(() => writeConfig({ cacheParent: 'new' })).toThrow('locked');
  expect(fs.readFileSync(file)).toEqual(before);
  expect(fs.readdirSync(state.dir)).toEqual(['config.toml']);
  writeConfig({ cacheParent: 'new' });
  expect(readConfig()).toMatchObject({ libraryPath: 'original', cacheParent: 'new' });
});

it('遇到损坏的配置时拒绝用局部修改覆盖原文件', async () => {
  const { writeConfig } = await import('./app-config');
  const file = path.join(state.dir, 'config.toml');
  const corrupt = 'libraryPath = "old"\nlanPeers = [';
  fs.writeFileSync(file, corrupt);
  expect(() => writeConfig({ cacheParent: 'new' })).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe(corrupt);
});

it('保存连接和忘记设备分别只替换一次配置', async () => {
  const { upsertLanPeer, getLanTarget, removeStoredLanPeer, getStoredLanPeer } = await import('./app-config');
  const rename = vi.spyOn(fs, 'renameSync');
  upsertLanPeer({ id: 'desk', name: 'desk', library_name: 'Library', url: 'http://localhost', peer_key: 'demo', last_connected_at_ms: 123 }, true);
  expect(getLanTarget()).toBe('desk');
  expect(getStoredLanPeer('desk')?.peer_key).toBe('demo');
  expect(rename).toHaveBeenCalledOnce();
  removeStoredLanPeer('desk');
  expect(getLanTarget()).toBeNull();
  expect(getStoredLanPeer('desk')).toBeNull();
  expect(rename).toHaveBeenCalledTimes(2);
});
