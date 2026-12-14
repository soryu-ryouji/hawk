import { it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PluginHost } from './host';
import { startMcp } from './mcp';
import { type Target } from './library';

it('标准 MCP 客户端可直接访问当前本地库，拒绝网页来源及越权写入', async () => {
  const write = vi.fn();
  const upstream = createServer((req, res) => {
    if (req.url?.includes('batch_update')) write();
    const data = req.url?.includes('global_filter')
      ? { folders: ['私密'], tags: [], categories: [] }
      : req.url?.includes('batch_update')
        ? { updated: 1 }
        : { items: [{ id: 'a', name: '图片', path: '不可外传', annotation: '私密备注' }] };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'success', data }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const addr = upstream.address();
  if (!addr || typeof addr === 'string') throw new Error();
  let current: Target = { kind: 'local', id: 'lib', label: '测试', credential: 'admin-only', remote: false, api_base: 'http://127.0.0.1:' + addr.port };
  const service = await startMcp(
    () => current,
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
      'hawk_list_commands',
      'hawk_run_command',
    ]);
    const result = await client.callTool({ name: 'hawk_search', arguments: {} });
    expect(JSON.stringify(result)).toContain('图片');
    expect(JSON.stringify(result)).not.toMatch(/私密备注|不可外传|admin-only/);
    const update = (id: string) => client.callTool({ name: 'hawk_organize', arguments: { ids: [id], star: 5 } });
    expect((await update('hidden')).isError).toBe(true);
    expect(write).not.toHaveBeenCalled();
    await update('a');
    expect(write).toHaveBeenCalledOnce();
    current = { ...current, id: 'different-library', credential: 'different-local' };
    expect((await client.listTools()).tools).toHaveLength(5);
    current = { ...current, remote: true };
    expect((await fetch(url, { method: 'POST', headers })).status).toBe(403);
  } finally {
    await client.close();
    service.stop();
    upstream.close();
    upstream.closeAllConnections();
  }
});
