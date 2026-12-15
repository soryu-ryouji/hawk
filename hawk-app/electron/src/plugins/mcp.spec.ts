import { it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PluginHost } from './host';
import { startMcp } from './mcp';
import { type Target } from './library';

it('MCP 跟随本地和远端库，拒绝网页来源、越权写入与重连期间的操作', async () => {
  const write = vi.fn();
  const calls: { path?: string; auth?: string }[] = [];
  let onSkeleton: (() => void) | undefined;
  const upstream = createServer((req, res) => {
    calls.push({ path: req.url, auth: req.headers.authorization });
    if (req.url?.includes('batch_update')) write();
    if (req.url?.includes('skeleton')) onSkeleton?.();
    if (req.url?.includes('thumbnail')) {
      res.end('webp-fixture');
      return;
    }
    const data = req.url?.includes('batch_update') ? { updated: 1 } : { items: [{ id: 'a', name: '图片', path: '不可外传', annotation: '私密备注' }] };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'success', data }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const addr = upstream.address();
  if (!addr || typeof addr === 'string') throw new Error();
  let current: Target = { kind: 'local', id: 'lib', label: '测试', credential: 'admin-only', remote: false, api_base: 'http://127.0.0.1:' + addr.port };
  let reconnecting = false;
  const service = await startMcp(
    () => (reconnecting ? null : current),
    'fixture',
    () => undefined,
    new PluginHost(),
    0,
  );
  const url = new URL('http://127.0.0.1:' + service.port + '/mcp');
  const client = new Client({ name: 'test', version: '0.1.0' });
  const headers = { Authorization: 'Bearer fixture' };
  try {
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { ...headers, Origin: 'https://example.org' } })).status).toBe(403);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
      'hawk_search',
      'hawk_thumbnail',
      'hawk_organize',
      'hawk_annotate',
      'hawk_list_commands',
      'hawk_run_command',
    ]);
    const result = await client.callTool({ name: 'hawk_search', arguments: {} });
    expect(JSON.stringify(result)).toContain('图片');
    expect(JSON.stringify(result)).not.toMatch(/私密备注|不可外传|admin-only/);
    const update = (id: string) => client.callTool({ name: 'hawk_organize', arguments: { ids: [id], star: 5 } });
    expect((await update('locked')).isError).toBe(true);
    expect(write).not.toHaveBeenCalled();
    await update('a');
    expect(write).toHaveBeenCalledOnce();
    expect(calls.some((c) => c.path?.includes('global_filter'))).toBe(false);
    current = { ...current, id: 'different-library', credential: 'different-local' };
    expect((await client.listTools()).tools).toHaveLength(6);
    const local = current;
    const remote: Target = {
      ...local,
      id: 'device-b',
      kind: 'lan',
      remote: true,
      peer_id: 'device-b',
      credential: 'peer-key',
      label: '书房',
      api_base: local.api_base + '/remote',
    };
    current = remote;
    calls.length = 0;
    expect(service.state()).toMatchObject({ ready: true, status: '远程 · 书房' });
    expect(JSON.stringify(await client.callTool({ name: 'hawk_search', arguments: {} }))).toContain('图片');
    const thumbnail = await client.callTool({ name: 'hawk_thumbnail', arguments: { id: 'a' } });
    expect(thumbnail.content).toMatchObject([{ type: 'image', mimeType: 'image/webp' }]);
    expect((await update('a')).isError).not.toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
    const annotate = (id: string) =>
      client.callTool({ name: 'hawk_annotate', arguments: { id, append_annotation: '白底的蓝色正方形', add_tags: ['几何图形'] } });
    expect((await annotate('locked')).isError).toBe(true);
    expect(calls.filter((c) => c.path?.endsWith('item/update'))).toHaveLength(0);
    const annotated = await annotate('a');
    expect(annotated.isError).not.toBe(true);
    expect(JSON.stringify(annotated)).not.toContain('私密备注');
    expect(calls.filter((c) => c.path?.endsWith('item/update'))).toHaveLength(1);
    expect(calls.every((c) => c.path?.startsWith('/remote/api/v1/') && c.auth === 'Bearer peer-key')).toBe(true);
    // 即使两台设备复用同一密钥，选中项校验后切库也不能继续写入。
    onSkeleton = () => {
      current = { ...remote, id: 'device-c', api_base: local.api_base + '/other' };
    };
    expect((await update('a')).isError).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
    reconnecting = true;
    expect(service.state().ready).toBe(false);
    expect((await fetch(url, { method: 'POST', headers })).status).toBe(503);
    current = local;
    reconnecting = false;
    expect(JSON.stringify(await client.callTool({ name: 'hawk_search', arguments: {} }))).toContain('图片');
    expect(calls.at(-1)?.auth).toBe('Bearer different-local');
  } finally {
    await client.close();
    service.stop();
    upstream.close();
    upstream.closeAllConnections();
  }
});
