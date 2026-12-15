// 在独立 Electron utility process 中加载原生推理库，一个进程只服务一个本地素材库。
import { loadEncoder, loadSemanticEncoder } from './encoder';
import path from 'node:path';
import { SemanticIndex } from './semantic';
import { VectorIndex } from './vectors';
import type { Thresholds } from './relevance';
import { LibraryAccess, scope, type Target } from './library';
import { openReader, regionVectors } from './image-analysis';
import type { AnalysisOptions, VisualQuery, VisualScope } from '../ipc-contract';

const send = (message: unknown) => process.parentPort.postMessage(message);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
async function run({
  target,
  dir,
  db,
  size,
  thresholds,
  analysis,
}: {
  target: Target;
  dir: string;
  db: string;
  size: number;
  thresholds: Thresholds;
  analysis: AnalysisOptions;
}) {
  const access = new LibraryAccess(target, () => target, new AbortController().signal);
  const index = new VectorIndex(db, analysis);
  let semantics: SemanticIndex | undefined;
  let building = false;
  async function syncText() {
    if (!semantics || building) return;
    building = true;
    try {
      const { items } = await access.skeleton({ include_search_text: true });
      await semantics.sync(items, (n, total) => send({ semantic: n < total ? '语义索引 ' + n + ' / ' + total : '' }));
    } catch {
      send({ semantic: '语义索引更新失败，稍后重试' });
    } finally {
      building = false;
    }
  }
  // 视觉模型加载期间也要能接收独立下载的文本模型。
  const loadText = async (textDir: string) => {
    try {
      semantics = new SemanticIndex(path.join(textDir, scope(target) + '.sqlite'), await loadSemanticEncoder(textDir));
      await syncText();
      setInterval(() => void syncText(), 60000);
    } catch {
      send({ semantic: '语义模型加载失败，重新启用可重试' });
    }
  };
  let read: Awaited<ReturnType<typeof openReader>> | undefined;
  let syncing = false;
  async function sync() {
    if (syncing) return;
    syncing = true;
    try {
      const ids = await access.ids();
      const pending = index.reconcile(ids);
      let done = ids.size - pending.length;
      let skipped = 0;
      const status = (note = '', progress = ids.size ? done / ids.size : 1) =>
        send({
          state: {
            ready: done > skipped || ids.size === 0,
            progress,
            status:
              (analysis.gpu ? 'DirectML · ' : '') + '本地索引 ' + (done - skipped) + ' / ' + ids.size + (skipped ? ' · 跳过 ' + skipped + ' 张' : '') + note,
          },
        });
      status();
      for (const id of pending) {
        try {
          index.put(id, await model.image(await access.thumbnail(id)));
        } catch {
          skipped++;
        }
        done++;
        if (done === ids.size || done === 1 || done % 5 === 0) status();
      }
      // 基础向量优先。增强分析分时间片处理，定期让新导入的素材插队。
      const queue = index.pendingAnalysis();
      if (!queue.length) return;
      const total = done - skipped;
      const start = Date.now();
      let processed = total - queue.length;
      let failed = 0;
      let readerFailed = false;
      const report = () =>
        status(
          ' · 细节分析 ' + processed + ' / ' + total + (readerFailed ? ' · 文字识别启动失败' : '') + (failed ? ' · 失败 ' + failed : ''),
          processed / total,
        );
      report();
      if (!read && queue.some((job) => job.ocr)) {
        try {
          read = await openReader();
        } catch {
          readerFailed = true;
          report();
        }
      }
      for (const job of queue) {
        if (Date.now() - start > 55000) break;
        if (!read && !job.regions) continue;
        try {
          const bytes = await access.thumbnail(job.id, 1024);
          const regions = job.regions ? await regionVectors(bytes, model.image) : null;
          const ocr = job.ocr && read ? await read(bytes) : null;
          index.saveAnalysis(job.id, ocr, regions);
        } catch {
          failed++;
        }
        processed++;
        if (processed === total || processed % 5 === 0) report();
      }
      if (processed === total && !failed && !readerFailed) status();
    } catch (e) {
      send({ state: { error: message(e), ready: false } });
    } finally {
      syncing = false;
    }
  }
  process.parentPort.on('message', async ({ data }: { data: { textDir: string } | { id: number; query: VisualQuery; filter: VisualScope } }) => {
    if ('textDir' in data) return loadText(data.textDir);
    const { id, query } = data;
    try {
      const source = 'id' in query ? query.id : undefined;
      const text = 'text' in query ? query.text : undefined;
      if (source) await access.requireIds([source]);
      const vector = 'text' in query ? await model.text(query.text) : await model.image('id' in query ? await access.thumbnail(query.id) : query.image);
      const { items } = await access.skeleton({ ...data.filter, include_search_text: !!text });
      if (source && !items.some((item) => item.id === source)) throw new Error('当前素材不可用于搜索');
      const semantic =
        text && semantics
          ? await semantics
              .scores(items, text, () => void syncText())
              .catch(() => {
                send({ semantic: '本次语义检索失败' });
                return undefined;
              })
          : undefined;
      send({ id, ids: index.rank(items, vector, { text, source, semantic }, thresholds) });
    } catch (e) {
      send({ id, error: message(e) });
    }
  });
  const model = await loadEncoder(dir, size, analysis.gpu);
  await sync();
  setInterval(() => void sync(), 60000);
}
process.parentPort.once('message', ({ data }) => void run(data).catch((e) => send({ state: { error: message(e), ready: false } })));
