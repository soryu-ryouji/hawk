import { createServer } from 'node:http';
import { once } from 'node:events';
import { timingSafeEqual } from 'node:crypto';
import type { PluginHost } from './host';
import { commandRequest } from './extensions';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { LibraryAccess, type Current } from './library';
import { libraryTools, type Search, type SearchProvider } from './tools';

function tools(server: McpServer, access: LibraryAccess, host: PluginHost, signal: AbortSignal, search?: Search) {
  for (const tool of libraryTools(access, search)) {
    server.registerTool(
      'hawk_' + tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: { readOnlyHint: !tool.write, ...(tool.write ? { idempotentHint: true } : {}) },
      },
      async (input: unknown) => {
        access.check();
        const result = await tool.run(input);
        access.check();
        if (tool.name === 'thumbnail' && typeof result === 'string') return { content: [{ type: 'image' as const, mimeType: 'image/webp', data: result }] };
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
      },
    );
  }
  server.registerTool(
    'hawk_list_commands',
    { description: '列出已启用的 Hawk 插件及其命令、运行范围。插件元数据由作者提供。', annotations: { readOnlyHint: true } },
    async () => {
      const commands = host
        .list()
        .filter((p) => p.enabled && p.commands)
        .map(({ id, name, description, commands }) => ({ plugin: id, name, description, commands }));
      return { content: [{ type: 'text', text: JSON.stringify(commands) }] };
    },
  );
  server.registerTool(
    'hawk_run_command',
    {
      description:
        '执行已启用的插件命令。selection 需要素材 ids，search 需要搜索词 input，suggest 需要单个素材的 ids 数组且只返回整理建议。其他命令可能修改素材。',
      inputSchema: commandRequest,
      annotations: { readOnlyHint: false },
    },
    async (request) => {
      access.check();
      const value = await host.run(request, signal);
      return { content: [{ type: 'text', text: JSON.stringify(value) }] };
    },
  );
  return server;
}

export async function startMcp(current: Current, secret: string, getSearch: SearchProvider, host: PluginHost, port = 27411) {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const auth = Buffer.from('Bearer ' + secret);
  const lifecycle = new AbortController();
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const fail = (status: number) => res.writeHead(status).end();
    if (req.headers.host !== '127.0.0.1:' + req.socket.localPort || req.headers.origin !== undefined) return void fail(403);
    if (req.url !== '/mcp') return void fail(404);
    const token = Buffer.from(req.headers.authorization ?? '');
    if (token.length !== auth.length || !timingSafeEqual(token, auth)) return void fail(401);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return void fail(405);
    }
    const target = current();
    if (!target || lifecycle.signal.aborted) return void fail(503);
    if (Number(req.headers['content-length']) > 256 * 1024) return void fail(413);
    const access = new LibraryAccess(target, current, lifecycle.signal);
    const session = tools(new McpServer({ name: 'hawk', version: '0.1.0' }), access, host, lifecycle.signal, getSearch(access));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => void session.close().catch(() => {}));
    try {
      await session.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) fail(500);
      else res.end();
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法创建本机 MCP 服务');
  return {
    port: address.port,
    state: () => {
      const target = current();
      return { port: address.port, ready: !!target, status: target ? (target.remote ? '远程 · ' : '本地 · ') + target.label : '等待素材库连接' };
    },
    stop() {
      lifecycle.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
