import { utilityProcess, type UtilityProcess } from 'electron';
import path from 'node:path';
import { ELECTRON_DIR } from '../paths';
import { scope, type Current, local } from './library';
import { modelDir, prepareModel, prepareTextModel } from './model';
import type { Model } from './model-catalog';
import type { AnalysisOptions, VisualQuery, VisualScope } from '../ipc-contract';
import type { Runtime } from './host';

import { scopeSchema, querySchema } from './tools';

export function startAi(current: Current, model: Model, analysis: AnalysisOptions) {
  const dir = modelDir(model);
  const lifecycle = new AbortController();
  let state: ReturnType<Runtime['state']> = { status: '正在校验模型…', ready: false };
  let process: UtilityProcess | undefined;
  let credential: string | undefined;
  let textDir: string | undefined;
  let note = '';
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
      if (typeof event.semantic === 'string') note = event.semantic;
      else if (event.state) state = event.state;
      else pending.get(event.id)?.(event.error, event.ids);
    });
    child.once('exit', () => {
      if (process !== child) return;
      process = undefined;
      state = { error: analysis.gpu ? '索引进程已停止，请尝试关闭 GPU 加速' : '索引进程已停止，请重新启用。', ready: false };
      reset();
    });
    child.postMessage({
      target,
      dir,
      analysis,
      size: model.size,
      thresholds: model.thresholds,
      db: path.join(dir, scope(target) + (analysis.gpu ? '-dml.sqlite' : '.sqlite')),
    });
    if (textDir) child.postMessage({ textDir });
  }
  const fail = (e: unknown) => {
    state = { error: e instanceof Error ? e.message : String(e), ready: false };
  };
  void prepareModel(model, lifecycle.signal, (progress) => {
    state = { status: '下载本地模型 ' + Math.floor(progress * 100) + '%', progress, ready: false };
  })
    .then(() => {
      if (lifecycle.signal.aborted) return;
      connect();
      if (analysis.semantic) {
        note = '校验语义模型…';
        void prepareTextModel(lifecycle.signal, (p) => {
          note = '下载语义模型 ' + Math.floor(p * 100) + '%';
        })
          .then((dir) => {
            if (lifecycle.signal.aborted) return;
            textDir = dir;
            note = '加载语义模型…';
            process?.postMessage({ textDir });
          })
          .catch(() => {
            note = '语义模型下载失败，重新启用可重试';
          });
      }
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
    state: () => {
      if (state.ready && credential !== current()?.credential) return { ready: false, status: '等待本地素材库' };
      return note && process && state.status ? { ...state, status: state.status + ' · ' + note } : state;
    },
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
