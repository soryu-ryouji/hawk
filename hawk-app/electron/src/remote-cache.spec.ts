import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { MediaCache } from './remote-cache';

let directory: string;
let db: MediaCache;
const a = 'a'.repeat(64),
  b = 'b'.repeat(64),
  c = 'c'.repeat(64);
const save = (key: string, pin = false) => db.store(key, '子目录/文件.mov', 4, (f) => writeFile(f, 'abcd'), pin);
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'hawk-media-'));
  db = new MediaCache({ enabled: true, directory, limitGB: 8 / 1024 ** 3 });
});
afterEach(async () => {
  db.close();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});
it('重启后仍可读取原件；自动清理按最近使用时间排序', async () => {
  let clock = 1;
  vi.spyOn(Date, 'now').mockImplementation(() => clock++);
  await save(a);
  await save(b);
  const options = db.options;
  db.close();
  db = new MediaCache(options);
  expect(await readFile((await db.hit(a))!, 'utf8')).toBe('abcd');
  await save(c);
  expect(await db.hit(b)).toBeNull();
  expect(db.bytes).toBe(8);
});
it('常驻文件不自动淘汰，取消常驻后可清理', async () => {
  await save(a, true);
  await save(b);
  await save(c);
  await db.clean(true);
  expect(await db.hit(a)).toBeTruthy();
  expect(db.bytes).toBe(4);
  db.pin(a, false);
  await db.clean(true);
  expect(db.bytes).toBe(0);
});
it('残缺的下载和清理时尚未完成的写入不入库', async () => {
  await db.store(a, 'a.png', 4, (f) => writeFile(f, 'abc'));
  await db.store(b, 'b.png', 4, async (f) => {
    await writeFile(f, 'abcd');
    await db.clean(true);
  });
  expect(db.bytes).toBe(0);
});
it('无 Range 的分段响应不能被缓存或固定为完整原件', async () => {
  vi.resetModules();
  vi.doMock('./paths', () => ({ CONFIG_DIR: directory }));
  const { mediaResponse, cacheAction, closeMediaCache } = await import('./remote-cache');
  const target = { api_base: 'http://example.test', kind: 'lan' as const, remote: true, credential: 'test', peer_id: 'peer', label: 'test' };
  const request = new Request('hawk-media://media/file?peer=peer&id=' + a + '&path=clip.mov');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('abcd', { headers: { 'content-length': '4', 'content-range': 'bytes 0-3/8' } })),
  );
  try {
    const res = await mediaResponse(target, request);
    await res.arrayBuffer();
    expect(res.ok).toBe(false);
    expect((await cacheAction(target, { action: 'status' })).bytes).toBe(0);
    await expect(cacheAction(target, { action: 'pin', id: a, path: 'clip.mov' })).rejects.toThrow();
    const partial = () => new Response('cdef', { status: 206, headers: { 'content-length': '4', 'content-range': 'bytes 2-5/8' } });
    vi.mocked(fetch).mockResolvedValueOnce(partial()).mockResolvedValueOnce(partial());
    expect((await mediaResponse(target, request)).status).toBe(502);
    const playback = await mediaResponse(target, new Request(request.url, { headers: { range: 'bytes=2-5' } }));
    expect(playback.status).toBe(206);
    expect(await playback.text()).toBe('cdef');
    expect((await cacheAction(target, { action: 'status' })).bytes).toBe(0);
  } finally {
    await closeMediaCache();
    vi.unstubAllGlobals();
    vi.doUnmock('./paths');
  }
});

it('权限校验失败时禁止读取本地原件，视频范围请求只返回所需片段', async () => {
  vi.resetModules();
  vi.doMock('./paths', () => ({ CONFIG_DIR: directory }));
  const { mediaResponse, rememberOriginal, cacheAction, closeMediaCache } = await import('./remote-cache');
  const target = { api_base: 'http://example.test', kind: 'lan' as const, remote: true, credential: 'secret', peer_id: 'peer', label: 'test' };
  const source = join(directory, 'clip.mov');
  await writeFile(source, '12345678');
  const auth = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValue(new Response(null, { headers: { 'content-length': '8', 'content-type': 'video/quicktime' } }));
  vi.stubGlobal('fetch', auth);
  const req = () => new Request('hawk-media://media/file?peer=peer&id=' + a + '&path=clip.mov', { headers: { range: 'bytes=2-5' } });
  try {
    await rememberOriginal(target, a, 'clip.mov', source);
    expect((await mediaResponse(target, req())).status).toBe(403);
    const res = await mediaResponse(target, req());
    expect(res.status).toBe(206);
    expect(await res.text()).toBe('3456');
    expect(auth.mock.calls.map((c) => c[1].method)).toEqual(['HEAD', 'HEAD']);
    const { downloadRemoteItem } = await import('./file-download');
    const destination = join(directory, 'export.mov');
    await writeFile(destination, 'previous');
    const request = { id: a, path: 'clip.mov', filename: 'clip.mov', size: 10 };
    await expect(downloadRemoteItem(target, request, destination)).rejects.toThrow('缓存大小');
    expect(await readFile(destination, 'utf8')).toBe('previous');
    await downloadRemoteItem(target, { ...request, size: 8 }, destination);
    expect(await readFile(destination, 'utf8')).toBe('12345678');
    await cacheAction(target, { action: 'clear' });
    auth.mockResolvedValueOnce(new Response('abcdefgh', { headers: { 'content-length': '8', 'content-type': 'video/quicktime' } }));
    expect(await (await mediaResponse(target, new Request(req().url))).text()).toBe('abcdefgh');
    expect(await (await mediaResponse(target, req())).text()).toBe('cdef');
    expect(auth.mock.calls.slice(-2).map((c) => c[1].method)).toEqual(['GET', 'HEAD']);
  } finally {
    await closeMediaCache();
    vi.unstubAllGlobals();
    vi.doUnmock('./paths');
  }
});
