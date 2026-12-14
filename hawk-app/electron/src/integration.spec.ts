import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startIntegration } from './integration';
import type { ConnectionDescriptor } from './ipc-contract';
import { currentTarget, fetchFolderList, createFolder, addItemByBase64 } from '../../../hawk-browser-extension/lib/api';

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

beforeEach(async () => {
  target = peer;
  server = await startIntegration(27401, () => target);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('缺少监听地址');
  expect(address.address).toBe('127.0.0.1');
  expect(address.port).not.toBe(27401);
  base = `http://127.0.0.1:${address.port}/integration/v1`;
  const send = globalThis.fetch;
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
    await addItemByBase64(info, 'YQ==', 'https://example.org', '收藏');
    expect(upstream.mock.calls.map(([url]) => url)).toEqual(['/folder/list', '/folder/create', '/item/add'].map((path) => peer.api_base + '/api/v1' + path));
    expect(upstream.mock.calls[2][1]).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer test-key' }, redirect: 'error' });
    expect(JSON.parse(upstream.mock.calls[2][1].body)).toEqual({ img_base64: 'YQ==', website: 'https://example.org', folder_path: '收藏' });
  });

  it('同一端口切换库、断开和远端 401 均不重放写入', async () => {
    const local = { ...peer, kind: 'local' as const, remote: false, id: '/first', api_base: 'http://127.0.0.1:27371', credential: 'local-admin' };
    target = local;
    const info = await currentTarget();
    target = { ...local, id: '/second' };
    await expect(currentTarget(info.target_id)).rejects.toThrow('已切换');
    await expect(createFolder(info, 'x')).rejects.toThrow('已切换');
    target = null;
    await expect(currentTarget()).rejects.toThrow('等待连接恢复');
    expect(upstream).not.toHaveBeenCalled();
    target = peer;
    upstream.mockResolvedValueOnce(Response.json({ status: 'error', error: { message: '授权已失效' } }, { status: 401 }));
    await expect(addItemByBase64(await currentTarget(), 'YQ==')).rejects.toThrow('授权已失效');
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
    const bad = await fetch(base + '/items', { method: 'POST', headers, body: JSON.stringify({ path: 'private.png', img_base64: 'YQ==' }) });
    expect(bad.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });
});
