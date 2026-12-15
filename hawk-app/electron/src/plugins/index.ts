import { randomBytes } from 'node:crypto';
import { startMcp } from './mcp';
import { app, clipboard, ipcMain } from 'electron';
import { IPC, type PluginSnapshot, type PluginChange, type VisualQuery, type VisualScope } from '../ipc-contract';
import { readConfig, writeConfig, getApiPort } from '../app-config';
import { integrationTarget, localTarget } from '../connections';
import { setAiProvider } from '../server';
import { startIntegration } from '../integration';
import { PluginHost } from './host';
import { Extensions, commandRequest } from './extensions';
import { startAi } from './ai';
import { LibraryAccess, active } from './library';
import { remoteAiState, remoteSearch } from './remote-ai';
import type { SearchProvider } from './tools';

export async function registerPlugins() {
  const host = new PluginHost();
  const config = readConfig();
  let ai: ReturnType<typeof startAi> | undefined;
  host.register({
    id: 'browser',
    group: 'connections',
    name: '浏览器图片收集',
    description: '在浏览器右键保存图片、拖动到文件夹，或批量采集到当前素材库。',
    defaultOn: true,
    async start() {
      const server = await startIntegration(getApiPort(), integrationTarget);
      return {
        state() {
          const address = server.address();
          return {
            port: address && typeof address === 'object' ? address.port : undefined,
            ready: server.listening,
            status: integrationTarget()?.label || '等待素材库',
          };
        },
        stop() {
          server.close();
          server.closeAllConnections();
        },
      };
    },
  });
  host.register({
    id: 'ai',
    group: 'tools',
    name: 'AI 搜索',
    description: '用中英文描述或参考图查找相似素材。首次下载约 412 MB 模型，图片与索引保留在本机。',
    start() {
      const service = startAi(localTarget);
      setAiProvider(service);
      ai = service;
      return {
        state: service.state,
        stop() {
          ai = undefined;
          setAiProvider(undefined);
          service.stop();
        },
      };
    },
  });
  let mcp: Awaited<ReturnType<typeof startMcp>> | undefined;
  let secret = config.mcpToken;
  const getSearch: SearchProvider = (access) => (access.target.kind === 'lan' ? remoteSearch(access) : ai?.state().ready ? ai.search : undefined);
  const extensions = new Extensions(host, integrationTarget, getSearch);
  host.register({
    id: 'mcp',
    group: 'tools',
    name: 'Hawk MCP',
    description: 'AI 客户端可搜索素材、读取缩略图、整理标签和分类、修改评分。操作会跟随当前库，包含远程库。',
    async start() {
      const token = secret || randomBytes(32).toString('hex');
      const service = await startMcp(integrationTarget, token, getSearch, host);
      secret = token;
      mcp = service;
      return {
        state: service.state,
        stop() {
          service.stop();
          mcp = undefined;
          secret = undefined;
        },
      };
    },
  });
  extensions.load();
  ipcMain.handle(IPC.pluginRun, (_event, request: unknown) => host.run(commandRequest.parse(request)));
  app.once('will-quit', () => host.close());
  await host.boot(config.plugins ?? {});
  const snapshot = async (): Promise<PluginSnapshot> => {
    const target = integrationTarget();
    const list = host.list();
    if (target?.kind === 'lan') {
      const remote = await remoteAiState(new LibraryAccess(target, integrationTarget, AbortSignal.timeout(4500)));
      return { list: list.map((p) => (p.id === 'ai' ? remote : p)) };
    }
    return { list };
  };
  ipcMain.handle(IPC.plugins, snapshot);
  ipcMain.handle(IPC.mcpCopy, () => {
    if (!mcp || !secret) throw new Error('请先启用 Hawk MCP');
    clipboard.writeText(
      JSON.stringify(
        {
          mcpServers: { hawk: { type: 'http', url: 'http://127.0.0.1:' + mcp.port + '/mcp', headers: { Authorization: 'Bearer ' + secret } } },
        },
        null,
        2,
      ),
    );
  });
  ipcMain.handle(IPC.aiSearch, async (_event, query: VisualQuery, filter?: VisualScope) => {
    const access = new LibraryAccess(active(integrationTarget), integrationTarget, AbortSignal.timeout(45000));
    const search = getSearch(access);
    if (!search) throw new Error(ai?.state().error || ai?.state().status || '请先启用 AI 搜索');
    const ids = await search(query, filter);
    access.check();
    return ids;
  });
  let busy = false;
  ipcMain.handle(IPC.pluginChange, async (_event, change: PluginChange) => {
    if (busy) throw new Error('插件正在切换');
    busy = true;
    try {
      if (change.op === 'install') {
        await extensions.install(change.source);
        return snapshot();
      }
      if (change.op === 'remove') {
        if (!host.list().some((p) => p.group === 'external' && p.id === change.id)) throw new Error('不能移除内置服务');
        const plugins = { ...readConfig().plugins };
        delete plugins[change.id];
        writeConfig({ plugins });
        extensions.remove(change.id);
        return snapshot();
      }
      if (change.op !== 'toggle' || typeof change.enabled !== 'boolean') throw new Error('插件操作无效');
      if (change.id === 'ai' && integrationTarget()?.kind === 'lan') throw new Error('请在库主机上管理 AI 搜索');
      await host.toggle(change.id, change.enabled, () =>
        writeConfig({
          plugins: { ...readConfig().plugins, [change.id]: change.enabled },
          ...(change.id === 'mcp' ? { mcpToken: change.enabled ? secret : undefined } : {}),
        }),
      );
      return snapshot();
    } finally {
      busy = false;
    }
  });
}
