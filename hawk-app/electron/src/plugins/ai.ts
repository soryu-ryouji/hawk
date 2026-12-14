import { utilityProcess, type UtilityProcess } from 'electron';
import path from 'node:path';
import { z } from 'zod';
import { ELECTRON_DIR } from '../paths';
import { scope, type Current, local } from './library';
import { modelDir, prepareModel } from './model';
import type { VisualQuery, VisualScope } from '../ipc-contract';
import type { Runtime } from './host';

const dimension = z.array(z.string().max(4096)).max(1).optional();
const scopeSchema = z.strictObject({
  folders: dimension,
  categories: dimension,
  tags: dimension,
  folders_exact: z.boolean().optional(),
  without_tags: z.boolean().optional(),
  without_categories: z.boolean().optional(),
});
const querySchema = z.union([
  z.strictObject({ text: z.string().trim().min(1).max(512) }),
  z.strictObject({ id: z.string().min(1).max(128) }),
  z.strictObject({ image: z.instanceof(Uint8Array).refine((v) => v.length > 0 && v.length <= 20 * 1024 * 1024) }),
]);

export function startAi(current: Current) {
  const lifecycle = new AbortController();
  let state: ReturnType<Runtime['state']> = { status: '正在校验模型…', ready: false };
  let process: UtilityProcess | undefined;
  let credential: string | undefined;
  let seq = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const pending = new Map<number, (err?: string, ids?: string[]) => void>();
  function reset() {
    const previous = process;
    process = undefined;
    previous?.kill();
    for (const finish of pending.values()) finish('搜索已取消');
  }
  function connect() {
    const target = current();
    if (!target || target.kind !== 'local') {
      credential = undefined;
      reset();
      state = { ready: false, status: '等待打开本地素材库' };
      return;
    }
    if (credential === target.credential) return;
    reset();
    credential = target.credential;
    state = { ready: false, status: '正在加载本地模型…' };
    const child = utilityProcess.fork(path.join(ELECTRON_DIR, 'inference.cjs'), [], { serviceName: 'Hawk AI' });
    process = child;
    child.on('message', (event) => {
      if (process !== child) return;
      if (event.state) state = event.state;
      else pending.get(event.id)?.(event.error, event.ids);
    });
    child.once('exit', () => {
      if (process !== child) return;
      process = undefined;
      state = { error: '索引进程已停止，请重新启用。', ready: false };
      reset();
    });
    child.postMessage({ target, dir: modelDir, db: path.join(modelDir, scope(target) + '.sqlite') });
  }
  const fail = (e: unknown) => {
    state = { error: e instanceof Error ? e.message : String(e), ready: false };
  };
  void prepareModel(lifecycle.signal, (progress) => {
    state = { status: '下载本地模型 ' + Math.floor(progress * 100) + '%', progress, ready: false };
  })
    .then(() => {
      if (lifecycle.signal.aborted) return;
      connect();
      timer = setInterval(() => {
        try {
          connect();
        } catch (e) {
          fail(e);
        }
      }, 2000);
    })
    .catch(fail);
  return {
    state: () => state,
    stop() {
      lifecycle.abort();
      clearInterval(timer);
      reset();
    },
    async search(input: VisualQuery, view: VisualScope = {}): Promise<string[]> {
      const query = querySchema.parse(input);
      const filter = scopeSchema.parse(view);
      if (!process || !state.ready || credential !== local(current).credential) throw new Error(state.error || state.status || '索引尚未就绪');
      if (pending.size >= 4) throw new Error('搜索繁忙，请稍后重试');
      const id = ++seq;
      const owner = credential;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => pending.get(id)?.('搜索超时'), 30000);
        pending.set(id, (err, ids) => {
          clearTimeout(timeout);
          pending.delete(id);
          if (err || current()?.credential !== owner || !ids) reject(new Error(err || '素材库已切换'));
          else resolve(ids);
        });
        process!.postMessage({ id, query, filter });
      });
    },
  };
}
