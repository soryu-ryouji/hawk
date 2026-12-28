import { once } from 'node:events';
import { openAsBlob } from 'node:fs';
import { mkdtempDisposable, readdir, truncate, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startIntegration } from './integration';
import type { ConnectionDescriptor } from './ipc-contract';
import { currentTarget, fetchFolderList, createFolder, uploadItem } from '../../../hawk-browser-extension/lib/api';

const peer = {
  api_base: 'http://192.168.1.8:27375',
  credential: 'test-key',
  label: '书房',
  kind: 'lan',
  remote: true,
  id: 'book',
} as const;
let server: Awaited<ReturnType<typeof startIntegration>>;
let target: (ConnectionDescriptor & { id: string }) | null;
let base: string;
const upstream = vi.fn();
const send = globalThis.fetch;

beforeEach(async () => {
  target = peer;
  server = await startIntegration(27401, () => target);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('缺少监听地址');
  expect(address.address).toBe('127.0.0.1');
  expect(address.port).not.toBe(27401);
  base = `http://127.0.0.1:${address.port}/integration/v1`;
  upstream.mockReset().mockImplementation(() => Response.json({ status: 'success', data: { children: [] } }));
  // 测试只访问自己的监听器，其他候选端口模拟未启动，避免接触正在运行的桌面端。
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url.includes('/api/v1/')) return upstream(url, init);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/integration\/v1\//);
    return url.startsWith(base + '/') ? send(url, init) : Promise.reject(new Error('offline'));
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('本机插件集成', () => {
  it('只返回不透明库标识与短期凭证，目录和图片请求使用桌面端的真实目标', async () => {
    const status = await fetch(base + '/status', { headers: { Origin: 'chrome-extension://test' } });
    expect(status.headers.get('access-control-allow-origin')).toBeNull();
    expect(status.headers.get('cache-control')).toBe('no-store');
    const data = await status.text();
    expect(data).not.toContain(peer.credential);
    expect(data).not.toContain(peer.api_base);
    const info = await currentTarget();
    expect(info.label).toBe(peer.label);
    await fetchFolderList(info);
    await createFolder(info, '收藏');
    const bytes = new Uint8Array([0, 0xff, 0x80, 0x41]);
    let received: Uint8Array | undefined;
    upstream.mockImplementationOnce(async (_, { body }: { body: FormData }) => {
      const file = body.get('file') as File;
      received = new Uint8Array(await file.arrayBuffer());
      return Response.json({ status: 'success' });
    });
    await uploadItem(info, { file: new File([bytes], '不可信.png'), website: 'https://example.org', folder_path: '收藏' });
    expect(upstream.mock.calls.map(([url]) => url)).toEqual(['/folder/list', '/folder/create', '/item/upload'].map((path) => peer.api_base + '/api/v1' + path));
    expect(upstream.mock.calls[2][1]).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer test-key' }, redirect: 'error' });
    const init = upstream.mock.calls[2][1];
    expect(init.headers).not.toHaveProperty('Content-Type');
    const form: FormData = init.body;
    expect(form.get('website')).toBe('https://example.org');
    expect(form.get('folder_path')).toBe('收藏');
    const file = form.get('file') as File;
    expect(file.name).toBe('blob');
    expect(received).toEqual(bytes);
  });

  it('插件入库被内容锁拒绝时提示核对已有素材，不透传解锁票据或锁内信息', async () => {
    const info = await currentTarget();
    const body = new FormData();
    body.append('file', new Blob(['sample']));
    const headers = { Authorization: 'Bearer ' + info.token, 'X-Hawk-Target': info.target_id, 'X-Hawk-Unlock': 'untrusted' };
    upstream.mockResolvedValueOnce(Response.json({ status: 'error', error: { code: 'LOCKED', message: 'private/file' } }, { status: 403 }));
    const response = await fetch(base + '/items', { method: 'POST', body, headers });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      status: 'error',
      error: { message: '内容已锁定，可能已收藏相同素材。请在 Hawk 解锁后检查素材库和回收站。扩展不共享桌面解锁状态。' },
    });
    expect(upstream).toHaveBeenCalledOnce();
    expect(new Headers(upstream.mock.calls[0][1].headers).has('X-Hawk-Unlock')).toBe(false);
  });

  it('上传权限不足和文件夹上锁时保留各自的错误', async () => {
    const info = await currentTarget();
    upstream.mockResolvedValueOnce(Response.json({ status: 'error', error: { code: 'READ_ONLY', message: '当前连接没有导入权限' } }, { status: 403 }));
    await expect(uploadItem(info, { file: new Blob(['sample']) })).rejects.toThrow('当前连接没有导入权限');
    upstream.mockResolvedValueOnce(Response.json({ status: 'error', error: { code: 'LOCKED', message: '文件夹已锁定' } }, { status: 403 }));
    await expect(createFolder(info, 'test')).rejects.toThrow('文件夹已锁定');
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('通过两个环回服务转发超过 256 MiB 的视频并释放临时文件', { timeout: 30_000 }, async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'hawk-integration-test-'));
    vi.stubEnv('TEMP', temp.path);
    vi.stubEnv('TMPDIR', temp.path);
    const size = 257 * 1024 ** 2;
    const source = join(temp.path, 'video.mp4');
    await writeFile(source, '1234ftyp');
    await truncate(source, size);
    let received = 0;
    await using daemon = createServer((req, res) => {
      req.on('data', (chunk) => (received += chunk.length));
      req.on('end', () => res.end(JSON.stringify({ status: 'success' })));
    });
    daemon.listen(0, '127.0.0.1');
    await once(daemon, 'listening');
    const address = daemon.address();
    if (!address || typeof address === 'string') throw new Error('缺少监听地址');
    target = { ...peer, api_base: 'http://127.0.0.1:' + address.port };
    upstream.mockImplementationOnce(send);
    await uploadItem(await currentTarget(), { file: await openAsBlob(source), website: 'https://x.com/test/status/42' });
    expect(received).toBeGreaterThan(size);
    expect(received).toBeLessThan(size + 1024);
    await expect.poll(() => readdir(temp.path)).toEqual(['video.mp4']);
  });

  it('接收上传只限制空闲时间，转发期间插件断开则取消请求', async () => {
    expect(server.requestTimeout).toBe(0);
    expect(server.headersTimeout).toBeGreaterThan(0);
    expect(server.timeout).toBeGreaterThan(0);
    const info = await currentTarget();
    upstream.mockImplementationOnce((_, { signal }: { signal: AbortSignal }) => {
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    });
    const controller = new AbortController();
    const body = new FormData();
    body.append('file', new Blob(['sample']));
    const headers = { Authorization: 'Bearer ' + info.token, 'X-Hawk-Target': info.target_id };
    const request = fetch(base + '/items', { method: 'POST', headers, body, signal: controller.signal });
    await expect.poll(() => upstream.mock.calls.length).toBe(1);
    const signal: AbortSignal = upstream.mock.calls[0][1].signal;
    controller.abort();
    await expect(request).rejects.toThrow();
    await expect.poll(() => signal.aborted).toBe(true);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('文件前后的文本字段按字节合计最多 1 MiB', async () => {
    const info = await currentTarget();
    const headers = { Authorization: 'Bearer ' + info.token, 'X-Hawk-Target': info.target_id };
    const body = new FormData();
    body.append('website', 'a'.repeat(1024 ** 2 - 3));
    body.append('file', new Blob(['test']));
    body.append('folder_path', '图');
    expect((await fetch(base + '/items', { method: 'POST', headers, body })).status).toBe(200);
    body.set('folder_path', '图x');
    expect((await fetch(base + '/items', { method: 'POST', headers, body })).status).toBe(413);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('截断表单、重复文件和无效字段不转发且清除已暂存的内容', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'hawk-integration-invalid-'));
    vi.stubEnv('TEMP', temp.path);
    vi.stubEnv('TMPDIR', temp.path);
    const info = await currentTarget();
    const headers = { Authorization: 'Bearer ' + info.token, 'X-Hawk-Target': info.target_id, 'Content-Type': 'multipart/form-data; boundary=x' };
    const file = '--x\r\nContent-Disposition: form-data; name="file"; filename="ignored"\r\n\r\nbytes\r\n';
    for (const body of [file, file + file + '--x--\r\n', file + '--x\r\nContent-Disposition: form-data; name="path"\r\n\r\nx\r\n--x--\r\n']) {
      expect((await fetch(base + '/items', { method: 'POST', headers, body })).status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
    await expect.poll(() => readdir(temp.path)).toEqual([]);
  });

  it('暂存失败提示检查临时目录，不向素材库发请求', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'hawk-integration-missing-'));
    vi.stubEnv('TEMP', join(temp.path, 'missing'));
    vi.stubEnv('TMPDIR', join(temp.path, 'missing'));
    await expect(uploadItem(await currentTarget(), { file: new Blob(['test']) })).rejects.toThrow('系统临时目录');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('同一端口切换库、断开和远端 401 均不重放写入', async () => {
    const local = { ...peer, kind: 'local' as const, remote: false, id: '/first', api_base: 'http://127.0.0.1:27371', credential: 'local-admin' };
    target = local;
    const info = await currentTarget();
    target = { ...local, id: '/second' };
    await expect(currentTarget(info.target_id)).rejects.toThrow('已切换');
    await expect(createFolder(info, 'x')).rejects.toThrow('已切换');
    await expect(uploadItem(info, { file: new Blob(['test']) })).rejects.toThrow('已切换');
    target = null;
    await expect(currentTarget()).rejects.toThrow('等待连接恢复');
    expect(upstream).not.toHaveBeenCalled();
    target = peer;
    upstream.mockResolvedValueOnce(Response.json({ status: 'error', error: { message: '授权已失效' } }, { status: 401 }));
    await expect(uploadItem(await currentTarget(), { file: new Blob(['a']) })).rejects.toThrow('授权已失效');
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('拒绝网页跨域、非法 Host、缺失凭证和越权操作', async () => {
    const badHost = await new Promise<number | undefined>((resolve, reject) => {
      request(base + '/status', { headers: { Host: 'example.org' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
        .on('error', reject)
        .end();
    });
    expect(badHost).toBe(403);
    expect((await fetch(base + '/status', { headers: { Origin: 'https://example.org' } })).status).toBe(403);
    expect((await fetch(base + '/folders')).status).toBe(401);
    const info = await currentTarget();
    const headers = { Authorization: 'Bearer ' + info.token, 'X-Hawk-Target': info.target_id, 'Content-Type': 'application/json' };
    expect((await fetch(base + '/lan', { headers })).status).toBe(404);
    const bad = await fetch(base + '/items', { method: 'POST', headers, body: JSON.stringify({ path: 'private.png' }) });
    expect(bad.status).toBe(400);
    const auth = { Authorization: headers.Authorization, 'X-Hawk-Target': info.target_id };
    for (const key of ['path', 'name', 'tags', 'file', 'website']) {
      const form = new FormData();
      form.append('file', new Blob(['a']));
      form.append('website', 'https://example.org');
      form.append(key, 'unexpected');
      expect((await fetch(base + '/items', { method: 'POST', headers: auth, body: form })).status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });
});
