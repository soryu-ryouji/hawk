import { app, ipcMain } from 'electron';
import { IPC, type PluginSnapshot, type PluginChange, type VisualQuery, type VisualScope } from '../ipc-contract';
import { readConfig, writeConfig, getApiPort } from '../app-config';
import { integrationTarget } from '../connections';
import { startIntegration } from '../integration';
import { PluginHost } from './host';
import { startAi } from './ai';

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
      const service = startAi(integrationTarget);
      ai = service;
      return {
        state: service.state,
        stop() {
          ai = undefined;
          service.stop();
        },
      };
    },
  });
  app.once('will-quit', () => host.close());
  await host.boot(config.plugins ?? {});
  const snapshot = (): PluginSnapshot => ({ list: host.list() });
  ipcMain.handle(IPC.plugins, snapshot);
  ipcMain.handle(IPC.aiSearch, (_event, query: VisualQuery, filter?: VisualScope) => {
    if (!ai) throw new Error('请先启用 AI 搜索');
    return ai.search(query, filter);
  });
  let busy = false;
  ipcMain.handle(IPC.pluginChange, async (_event, change: PluginChange) => {
    if (busy) throw new Error('插件正在切换');
    busy = true;
    try {
      if (change.op !== 'toggle' || typeof change.enabled !== 'boolean') throw new Error('插件操作无效');
      await host.toggle(change.id, change.enabled, () => writeConfig({ plugins: { ...readConfig().plugins, [change.id]: change.enabled } }));
      return snapshot();
    } finally {
      busy = false;
    }
  });
}
