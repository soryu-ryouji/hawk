import { Worker } from 'node:worker_threads';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CONFIG_DIR, ELECTRON_DIR } from '../paths';
import { type Current, LibraryAccess, active } from './library';
import { itemIds, rankedIds, scopeSchema, libraryTools, type SearchProvider } from './tools';
import type { Definition, PluginHost } from './host';
import type { Job } from './sandbox';

const extensionId = z.string().regex(/^[a-z][a-z0-9-]{0,30}(\.[a-z][a-z0-9-]{0,30}){1,3}$/);
const commandId = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const title = z.string().trim().min(1).max(64);
const manifest = z.strictObject({
  id: extensionId,
  name: title,
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  description: z.string().trim().min(1).max(320),
  commands: z
    .array(z.strictObject({ id: commandId, title, scope: z.enum(['selection', 'library', 'search', 'suggest']) }))
    .min(1)
    .max(24)
    .refine((arr) => new Set(arr.map((c) => c.id)).size === arr.length, '命令 ID 不能重复'),
});
const sourceSchema = z
  .string()
  .min(1)
  .refine((s) => Buffer.byteLength(s) <= 512 * 1024, '脚本不能超过 512 KB');
const installed = z.strictObject({ meta: manifest, source: sourceSchema });
export const commandRequest = z.strictObject({
  plugin: z.union([extensionId, z.literal('organize')]),
  command: commandId,
  ids: itemIds.optional(),
  input: z.string().max(4096).optional(),
  view: scopeSchema.optional(),
});

type Methods = ReturnType<typeof libraryTools>;
function runWorker(job: Job, signal: AbortSignal, tools: Methods = []): Promise<unknown> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(ELECTRON_DIR, 'plugin-worker.cjs'), { workerData: job, resourceLimits: { maxOldGenerationSizeMb: 64 } });
    let finished = false;
    function end(error?: string, value?: unknown) {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', abort);
      void worker.terminate();
      if (error) reject(new Error(error));
      else resolve(value);
    }
    const abort = () => end('插件已停止或命令超时');
    signal.addEventListener('abort', abort, { once: true });
    worker.once('error', (e) => end(e.message));
    worker.once('exit', () => end('插件意外退出'));
    worker.on('message', async ({ done, value, error, name, input }) => {
      if (finished) return;
      if (done || error) return end(error, value);
      const tool = tools.find((t) => t.name === name);
      if (!tool) return end('此操作不可用，请检查插件或 AI 搜索状态');
      try {
        const data = await tool.run(input);
        if (!finished) worker.postMessage({ value: data });
      } catch (e) {
        if (!finished) worker.postMessage({ error: e instanceof Error ? e.message : '操作失败' });
      }
    });
  });
}

// 安装时仅解析清单，不提供素材库接口。冷启动只读清单，命令被调用时才创建隔离的 JS 环境。
export class Extensions {
  constructor(
    private host: PluginHost,
    private current: Current,
    private getSearch: SearchProvider,
    private dir = path.join(CONFIG_DIR, 'plugins'),
  ) {}
  private file(id: string) {
    return path.join(this.dir, 'plugin-' + extensionId.parse(id) + '.json');
  }
  private definition({ meta, source }: z.infer<typeof installed>): Definition {
    return {
      ...meta,
      group: 'external',
      start: () => {
        const lifetime = new AbortController();
        let running = false;
        return {
          state: () => ({ ready: true, status: running ? '正在运行…' : 'v' + meta.version + ' · ' + meta.commands.length + ' 个命令' }),
          stop: () => lifetime.abort(),
          run: async (request, parent) => {
            if (running) throw new Error('此插件已有命令在运行');
            const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(45000), ...(parent ? [parent] : [])]);
            const access = new LibraryAccess(active(this.current), this.current, signal);
            running = true;
            try {
              if (request.ids) await access.requireIds(request.ids);
              const scope = meta.commands.find((c) => c.id === request.command)?.scope;
              const readOnly = scope === 'search' || scope === 'suggest';
              const tools = libraryTools(access, this.getSearch(access), request.view).filter((t) => !readOnly || !t.write);
              const result = await runWorker(
                { source, command: request.command, ids: request.ids, input: request.input, methods: tools.map((t) => t.name) },
                signal,
                tools,
              );
              access.check();
              if (scope === 'search') {
                const parsed = rankedIds.safeParse(result);
                if (!parsed.success) throw new Error('搜索插件需返回不超过 200 个素材 ID 的数组');
                if (!parsed.data.length) return [];
                const visible = await access.ids({ ...request.view, ids: parsed.data });
                return [...new Set(parsed.data)].filter((id) => visible.has(id));
              }
              return result;
            } finally {
              running = false;
            }
          },
        };
      },
    };
  }
  load() {
    let files: string[];
    try {
      files = readdirSync(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('读取插件目录失败', e);
      return;
    }
    for (const file of files) {
      if (!file.startsWith('plugin-') || !file.endsWith('.json')) continue;
      try {
        const data = installed.parse(JSON.parse(readFileSync(path.join(this.dir, file), 'utf8')));
        if (path.basename(this.file(data.meta.id)) !== file) throw new Error('插件 ID 不匹配');
        this.host.register(this.definition(data));
      } catch {
        console.warn('无法加载插件', file);
      }
    }
  }
  async install(text: unknown) {
    const source = sourceSchema.parse(text);
    const result = manifest.safeParse(await runWorker({ source, methods: [] }, AbortSignal.timeout(5000)));
    if (!result.success) throw new Error('插件清单错误 · ' + result.error.issues[0].path.join('.') + ' ' + result.error.issues[0].message);
    const meta = result.data;
    const previous = this.host.list().find((p) => p.id === meta.id);
    if (previous?.enabled) throw new Error('请先停用「' + previous.name + '」再导入更新');
    if (previous && previous.group !== 'external') throw new Error('插件 ID 已占用');
    const file = this.file(meta.id);
    mkdirSync(this.dir, { recursive: true });
    const temp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify({ meta, source }), { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    if (previous) this.host.remove(meta.id);
    this.host.register(this.definition({ meta, source }));
  }
  remove(id: string) {
    if (!this.host.list().some((p) => p.id === id && p.group === 'external')) throw new Error('无法移除该插件');
    rmSync(this.file(id), { force: true });
    this.host.remove(id);
  }
}
