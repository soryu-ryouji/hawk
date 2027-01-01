// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureApi, request, setUnlockTicket } from './client';
vi.mock('@/shared/lib/platform', () => ({
  hasShell: true,
  shell: {
    getConnection: async () => ({ kind: 'lan', api_base: 'http://test', credential: 'demo', peer_id: 'peer' }),
    remoteCache: async () => ({ enabled: true }),
  },
}));
import { cacheableMetadata, clearMetadataCache, metadataEntry, setLockFree, setMetadataEnabled, switchMetadataScope } from './metadata-cache';

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  switchMetadataScope('one');
  setMetadataEnabled(true);
  setLockFree(true);
});
afterEach(() => {
  switchMetadataScope('');
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('仅允许列表和详情读取，不保存写请求和凭证', () => {
  expect(cacheableMetadata('POST', '/api/v1/item/skeleton')).toBe(true);
  expect(cacheableMetadata('GET', '/api/v1/tag/list')).toBe(true);
  expect(cacheableMetadata('GET', '/api/v1/item/detail')).toBe(true);
  expect(cacheableMetadata('POST', '/api/v1/item/update')).toBe(false);
  expect(cacheableMetadata('POST', '/api/v1/lock/unlock')).toBe(false);
});
it('切库和锁校验隔离，重开后同一作用域复用', async () => {
  (await metadataEntry('request'))?.save?.(['test']);
  switchMetadataScope('two');
  setMetadataEnabled(true);
  setLockFree(true);
  expect((await metadataEntry('request'))?.data).toBeUndefined();
  switchMetadataScope('one');
  setMetadataEnabled(true);
  expect(await metadataEntry('request')).toBeUndefined();
  setLockFree(true);
  expect((await metadataEntry('request'))?.data).toEqual(['test']);
  setLockFree(false);
  expect(localStorage.length).toBe(0);
});
it('过期、变更、停用和清理后拒绝旧请求回填', async () => {
  vi.useFakeTimers();
  (await metadataEntry('q'))?.save?.(1);
  vi.advanceTimersByTime(600_000);
  const old = await metadataEntry('q');
  expect(old?.data).toBeUndefined();
  await clearMetadataCache();
  old?.save?.(2);
  expect(localStorage.length).toBe(0);
  const disabled = await metadataEntry('q');
  setMetadataEnabled(false);
  disabled?.save?.(3);
  expect(await metadataEntry('q')).toBeUndefined();
  expect(localStorage.length).toBe(0);
});
it('远程库经角色和无锁校验后复用；写入与票据绕过缓存', async () => {
  configureApi({ api: 'http://test', credential: 'demo' });
  const fetch = vi.fn(async (url: URL) => ({
    ok: true,
    json: async () => ({
      status: 'success',
      data: url.pathname.endsWith('info')
        ? { channel: 'lan_peer' }
        : url.pathname.endsWith('lock/list')
          ? { unlocked: false, folders: [], tags: [], categories: [] }
          : ['a'],
    }),
  }));
  vi.stubGlobal('fetch', fetch);
  await request('GET', '/api/v1/app/info');
  await request('GET', '/api/v1/lock/list');
  const read = () => request('POST', '/api/v1/item/list', { body: { offset: 0 } });
  await read();
  expect(await read()).toEqual(['a']);
  expect(fetch).toHaveBeenCalledTimes(3);
  await request('POST', '/api/v1/item/update');
  await read();
  expect(fetch).toHaveBeenCalledTimes(5);
  setUnlockTicket('ticket');
  await read();
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('切换连接后不返回旧请求的响应', async () => {
  configureApi({ api: 'http://test', credential: 'old' });
  let resolve!: (value: Response) => void;
  const pending = new Promise<Response>((finish) => {
    resolve = finish;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => pending),
  );
  const previous = request('GET', '/api/v1/app/info');
  configureApi({ api: 'http://test', credential: 'new' });
  resolve(Response.json({ status: 'ok', data: { channel: 'loopback' } }));
  await expect(previous).rejects.toMatchObject({ name: 'AbortError' });
});
