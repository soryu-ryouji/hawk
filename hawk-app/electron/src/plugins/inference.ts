// 在独立 Electron utility process 中加载原生推理库，一个进程只服务一个本地素材库。
import { loadEncoder } from './encoder';
import { VectorIndex } from './vectors';
import type { Thresholds } from './relevance';
import { LibraryAccess, type Target } from './library';
import type { VisualQuery, VisualScope } from '../ipc-contract';

const send = (message: unknown) => process.parentPort.postMessage(message);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
async function run({ target, dir, db, size, thresholds }: { target: Target; dir: string; db: string; size: number; thresholds: Thresholds }) {
  const access = new LibraryAccess(target, () => target, new AbortController().signal);
  const index = new VectorIndex(db);
  const model = await loadEncoder(dir, size);
  let syncing = false;
  async function sync() {
    if (syncing) return;
    syncing = true;
    try {
      const ids = await access.ids();
      const pending = index.reconcile(ids);
      let done = ids.size - pending.length;
      let skipped = 0;
      const status = () =>
        send({
          state: {
            ready: done > skipped || ids.size === 0,
            progress: ids.size ? done / ids.size : 1,
            status: '本地索引 ' + (done - skipped) + ' / ' + ids.size + (skipped ? ' · 跳过 ' + skipped + ' 张' : ''),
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
    } catch (e) {
      send({ state: { error: message(e), ready: false } });
    } finally {
      syncing = false;
    }
  }
  process.parentPort.on('message', async ({ data }: { data: { id: number; query: VisualQuery; filter: VisualScope } }) => {
    const { id, query } = data;
    try {
      const source = 'id' in query ? query.id : undefined;
      const text = 'text' in query ? query.text : undefined;
      if (source) await access.requireIds([source]);
      const vector = 'text' in query ? await model.text(query.text) : await model.image('id' in query ? await access.thumbnail(query.id) : query.image);
      const { items } = await access.skeleton({ ...data.filter, include_search_text: !!text });
      if (source && !items.some((item) => item.id === source)) throw new Error('当前素材不可用于搜索');
      send({ id, ids: index.rank(items, vector, { text, source }, thresholds) });
    } catch (e) {
      send({ id, error: message(e) });
    }
  });
  await sync();
  setInterval(() => void sync(), 60000);
}
process.parentPort.once('message', ({ data }) => void run(data).catch((e) => send({ state: { error: message(e), ready: false } })));
