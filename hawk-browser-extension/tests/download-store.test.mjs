import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { itemCache, pendingJobs, removeJob, storeJob } from '../lib/download-store.ts';
import { runDownload } from '../lib/run-download.ts';

function job(id, count = 1) {
  const items = Array.from({ length: count }, (_, i) => ({
    kind: 'image', pageUrl: 'https://example.org/article', url: 'https://example.org/' + i + '.png',
  }));
  return { id, items, targetId: 'library', destination: '测试库', group: count > 1, expandPixiv: false,
    state: 'running', index: 0, saved: [] };
}

async function counts() {
  const db = await openDB('hawk-downloads');
  const result = await Promise.all(['jobs', 'checkpoints', 'chunks'].map((name) => db.count(name)));
  db.close();
  return result;
}

test('分块按数值偏移读取，未提交的分块不能推进断点，清理不影响其他任务', async () => {
  const a = job('a');
  const b = job('b');
  await storeJob(a);
  await storeJob(b);
  const cache = await itemCache(a.id, 0);
  const point = { url: a.items[0].url, type: 'image/png', loaded: 3 };
  await cache.append(new Blob(['abc']), point);
  await assert.rejects(cache.append(new Blob(['d']), { ...point, loaded: 5 }), /位置/);
  const reopened = await itemCache(a.id, 0);
  assert.equal(reopened.checkpoint.loaded, 3);
  await assert.rejects(reopened.file(), /尚未/);
  await reopened.append(new Blob(['defghij']), { ...point, loaded: 10 });
  await reopened.append(new Blob(['k']), { ...point, loaded: 11, complete: true });
  const file = await (await itemCache(a.id, 0)).file();
  assert.equal(file.type, 'image/png');
  assert.equal(await file.text(), 'abcdefghijk');
  const other = await itemCache(b.id, 0);
  await other.append(new Blob(['abc']), point);
  assert.deepEqual(await counts(), [2, 2, 4]);
  await removeJob(a.id);
  assert.deepEqual(await counts(), [1, 1, 1]);
  await other.reset();
  assert.equal(other.checkpoint, undefined);
  await removeJob(b.id);
  assert.deepEqual(await counts(), [0, 0, 0]);
});

test('已完成断点缺少分块时自动重下，不能上传残片或重复入库', async (t) => {
  const task = job('incomplete');
  const url = task.items[0].url;
  await storeJob(task);
  const cache = await itemCache(task.id, 0);
  await cache.append(new Blob(['old']), { url, type: 'image/png', loaded: 3, complete: true });
  const db = await openDB('hawk-downloads');
  await db.delete('chunks', [task.id, 0, 0]);
  db.close();
  const uploads = [];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    if (address.endsWith('/status')) return Response.json({ status: 'success', data: { target_id: task.targetId, token: 'test', label: '测试库' } });
    if (address.endsWith('/items')) {
      uploads.push(await options.body.get('file').text());
      return Response.json({ status: 'success' });
    }
    assert.equal(address, url);
    reads++;
    return new Response('new', { headers: { 'Content-Type': 'image/png' } });
  });
  try {
    await runDownload(task, new AbortController().signal, () => {}, async () => {});
    assert.equal(reads, 1);
    assert.deepEqual(uploads, ['new']);
    assert.deepEqual(task.saved, [0]);
  } finally {
    await removeJob(task.id);
  }
});

test('整组失败后跳过已成功项，入库失败不自动重发，手动重试复用完整缓存和新凭证', async (t) => {
  const task = job('group', 3);
  const downloads = [];
  const uploads = [];
  let deny = true;
  let token = 'first';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/status')) return Response.json({ status: 'success', data: { target_id: task.targetId, token, label: '测试库' } });
    if (url.endsWith('/items')) {
      assert.equal(options.headers.Authorization, 'Bearer ' + token);
      const data = await options.body.get('file').text();
      uploads.push(data);
      if (deny && data === '1.png') throw new TypeError('connection lost');
      return Response.json({ status: 'success' });
    }
    downloads.push(url);
    return new Response(url.split('/').pop(), { headers: { 'Content-Type': 'image/png' } });
  });
  const run = (record) => runDownload(record, new AbortController().signal, () => {}, async () => {});
  await assert.rejects(run(task), /第 2 项/);
  const [record] = await pendingJobs();
  assert.deepEqual(record.saved, [0, 2]);
  assert(!JSON.stringify(record).includes(token));
  assert.deepEqual(await counts(), [1, 1, 1]);
  assert.equal((await itemCache(record.id, 1)).checkpoint.complete, true);
  deny = false;
  token = 'refreshed';
  await run({ ...record, index: 0, error: undefined });
  assert.deepEqual(downloads, task.items.map((item) => item.url));
  assert.deepEqual(uploads, ['0.png', '1.png', '2.png', '1.png']);
  assert.deepEqual(await counts(), [1, 0, 0]);
  await removeJob(record.id);
});
