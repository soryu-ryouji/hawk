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
import { organizer } from './organize';
import { startAi } from './ai';
import { catalog, modelId, parseModel, presets } from './model-catalog';
import { LibraryAccess, active } from './library';
import { remoteAiState, remoteSearch } from './remote-ai';
import type { SearchProvider } from './tools';

export async function registerPlugins() {
  const host = new PluginHost();
  const config = readConfig();
  let ai: ReturnType<typeof startAi> | undefined;
  let models = catalog(config.aiModels);
  let analysis = {
    gpu: process.platform === 'win32' && config.aiAnalysis?.gpu === true,
    semantic: config.aiAnalysis?.semantic !== false,
    ocr: config.aiAnalysis?.ocr !== false,
    regions: config.aiAnalysis?.regions === true,
  };
  let selected = config.aiModel ?? modelId(presets[0]);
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
    description: '结合文字和画面搜索素材。首次启用会下载模型，分析和索引保留在本机。',
    start() {
      const model = models.find((m) => modelId(m) === selected);
      if (!model) throw new Error('请重新选择搜索模型');
      const service = startAi(localTarget, model, analysis);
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
  const organize = organizer(integrationTarget, config.vision);
  host.register(organize.definition);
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
  const jobs = new Map<string, AbortController>();
  ipcMain.handle(IPC.pluginRun, async (event, request: unknown) => {
    const input = commandRequest.parse(request);
    const key = event.sender.id + '/' + input.plugin;
    if (jobs.has(key)) throw new Error('此插件已有命令在运行');
    const job = new AbortController();
    jobs.set(key, job);
    try {
      return await host.run(input, job.signal);
    } finally {
      jobs.delete(key);
    }
  });
  ipcMain.on(IPC.cancelPlugin, (event, plugin: string) => jobs.get(event.sender.id + '/' + plugin)?.abort());
  app.once('will-quit', () => host.close());
  await host.boot(config.plugins ?? {});
  const snapshot = async (): Promise<PluginSnapshot> => {
    const target = integrationTarget();
    const list = host.list();
    list.find((p) => p.id === organize.definition.id)!.vision = organize.state();
    if (target?.kind === 'lan') {
      const remote = await remoteAiState(new LibraryAccess(target, integrationTarget, AbortSignal.timeout(4500)));
      return { list: list.map((p) => (p.id === 'ai' ? remote : p)) };
    }
    const local = list.find((p) => p.id === 'ai')!;
    local.model = selected;
    local.analysis = analysis;
    local.models = models.map((m, i) => ({
      id: modelId(m),
      name: m.name,
      mb: Math.ceil((m.vision.bytes + m.text.bytes + 34410279) / 1_000_000),
      external: i >= presets.length,
      repository: m.repository,
    }));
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
      if (change.op === 'analysis' || change.op === 'addModel' || change.op === 'removeModel' || change.op === 'selectModel') {
        if (integrationTarget()?.kind === 'lan') throw new Error('请在库主机上管理模型');
        if (change.op === 'selectModel' || change.op === 'analysis') {
          if (change.op === 'selectModel') {
            if (!models.some((m) => modelId(m) === change.id)) throw new Error('未找到模型');
            if (selected === change.id) return snapshot();
            writeConfig({ aiModel: change.id });
            selected = change.id;
          } else {
            if (!['ocr', 'regions', 'semantic', 'gpu'].includes(change.key) || typeof change.enabled !== 'boolean') throw new Error('无效分析选项');
            if (change.key === 'gpu' && process.platform !== 'win32') throw new Error('当前平台不支持 DirectML');
            const next = { ...analysis, [change.key]: change.enabled };
            writeConfig({ aiAnalysis: next });
            analysis = next;
          }
          if (ai) {
            await host.toggle('ai', false);
            await host.toggle('ai', true);
          }
        } else {
          let next;
          if (change.op === 'addModel') {
            const model = parseModel(change.source);
            if (models.some((m) => modelId(m) === modelId(model))) throw new Error('此模型已安装');
            next = [...models, model];
          } else {
            if (change.id === selected || !models.slice(presets.length).some((m) => modelId(m) === change.id)) throw new Error('只能移除未选中的外部模型');
            next = models.filter((m) => modelId(m) !== change.id);
          }
          writeConfig({ aiModels: next.slice(presets.length) });
          models = next;
        }
        return snapshot();
      }
      if (change.op === 'vision' || change.op === 'visionModels') {
        const available = await organize.change(change);
        const result = await snapshot();
        if (available) result.list.find((p) => p.id === organize.definition.id)!.vision!.available = available;
        return result;
      }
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
