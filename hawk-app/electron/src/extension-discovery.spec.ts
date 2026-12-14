import { once } from 'node:events';
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listenForExtension } from './extension-discovery';
import type { ConnectionDescriptor } from './ipc-contract';

let server: ReturnType<typeof listenForExtension>;
let target: ConnectionDescriptor | null;
let base: string;
const peer: ConnectionDescriptor = {
  api_base: 'http://192.168.1.8:27375',
  credential: 'test-key',
  label: '书房',
  kind: 'lan',
  remote: true,
};

beforeEach(async () => {
  target = null;
  server = listenForExtension(0, () => target);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('缺少监听地址');
  expect(address.address).toBe('127.0.0.1');
  base = `http://127.0.0.1:${address.port}/api/v1/app`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('纯远程插件发现', () => {
  it('按请求读取当前目标，切换和断开后不再返回旧密钥', async () => {
    const res = await fetch(base + '/admin-token', { headers: { Origin: 'chrome-extension://test' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    const { data: token } = (await res.json()) as { data: string };
    expect(token).toBeTruthy();
    const query = () => fetch(base + '/connection', { headers: { Authorization: 'Bearer ' + token } });
    expect((await query()).status).toBe(503);
    target = peer;
    const first = await query();
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(await first.json()).toEqual({ status: 'success', data: { mode: 'lan', api_base: peer.api_base, credential: peer.credential, label: peer.label } });
    target = { ...peer, api_base: 'http://192.168.1.9:27375', credential: 'second' };
    expect(await (await query()).json()).toMatchObject({ data: { api_base: target.api_base, credential: 'second' } });
    target = null;
    expect((await query()).status).toBe(503);
  });

  it('限制 Host、来源和凭证，只提供发现所需的两个 GET 接口', async () => {
    target = peer;
    const badHost = await new Promise<number | undefined>((resolve, reject) => {
      request(base + '/admin-token', { headers: { Host: 'example.org' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
        .on('error', reject)
        .end();
    });
    expect(badHost).toBe(403);
    expect((await fetch(base + '/admin-token', { headers: { Origin: 'https://example.org' } })).status).toBe(403);
    expect((await fetch(base + '/connection')).status).toBe(401);
    expect((await fetch(base + '/connection', { headers: { Authorization: 'Bearer invalid' } })).status).toBe(401);
    expect((await fetch(base + '/connection', { method: 'PUT' })).status).toBe(405);
    expect((await fetch(base + '/lan')).status).toBe(404);
  });
});
