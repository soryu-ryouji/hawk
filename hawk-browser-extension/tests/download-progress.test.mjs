import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { downloadMedia } from '../lib/download.ts';
import { downloadBlob, stageProgress } from '../lib/download-progress.ts';
import { describeProgress } from '../lib/save-progress.ts';

const video = {
  kind: 'x-video',
  url: 'https://video.twimg.com/ext_tw_video/12345/pu/vid/avc1/1280x720/hd.mp4',
  poster: 'https://pbs.twimg.com/ext_tw_video_thumb/12345/pu/img/cover.jpg',
  pageUrl: 'https://x.com/user/status/12345',
};

test('卡片区分下载、动图转换和入库，整组失败时显示实际保存数', () => {
  const task = { kind: 'x-video', id: 'example', index: 2, count: 3 };
  const describe = (step) => describeProgress({ ...task, ...step });
  assert.equal(describe({ stage: 'download', loaded: 29, total: 100 }).percent, 29);
  assert.equal(describe({ stage: 'download', loaded: 99, total: 100 }).percent, 99);
  assert.equal(describe({ stage: 'download', loaded: 512 * 1024 }).detail, '第 2 / 3 项 · 512 KiB');
  assert.equal(describe({ stage: 'convert', loaded: 5, total: 20 }).percent, 25);
  assert.deepEqual(describe({ stage: 'save', size: 3 * 1024 ** 3 }), { title: '正在入库', detail: '第 2 / 3 项 · 3 GiB' });
  assert.deepEqual(describe({ stage: 'error', saved: 1, error: '素材库已切换' }), {
    title: '已保存 1 / 3 项，部分失败', detail: '素材库已切换',
  });
});

test('视频首块到达时已报告，流结束时刷新实际字节数并保留 MP4 校验', async (t) => {
  const bytes = Buffer.from('0000ftypisom0123456789');
  const events = [];
  let stream;
  const body = new ReadableStream({ start(controller) { stream = controller; } });
  let response = new Response(body, { headers: { 'Content-Length': String(bytes.length) } });
  t.mock.method(globalThis, 'fetch', async () => response);
  const first = Promise.withResolvers();
  const pending = downloadMedia(video, (progress) => {
    events.push(progress);
    if (progress.loaded > 0) first.resolve();
  });
  stream.enqueue(bytes.subarray(0, 5));
  await first.promise;
  assert.deepEqual(events, [
    { stage: 'download', loaded: 0, total: bytes.length },
    { stage: 'download', loaded: 5, total: bytes.length },
  ]);
  stream.enqueue(bytes.subarray(5));
  stream.close();
  const file = await pending;
  assert.equal(file.type, 'video/mp4');
  assert.deepEqual(Buffer.from(await file.bytes()), bytes);
  assert.deepEqual(events.at(-1), { stage: 'download', loaded: bytes.length, total: bytes.length });
  response = new Response('#EXTM3U\n#EXT-X-VERSION:3');
  await assert.rejects(downloadMedia(video, () => {}), /MP4/);
});

test('图片报告实际字节，缺少长度、压缩传输或长度不符时不推算总大小', async (t) => {
  const source = { kind: 'image', url: 'https://pbs.twimg.com/media/Photo.jpg', pageUrl: 'https://x.com/home' };
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  for (const headers of [
    {}, { 'Content-Length': '0' }, { 'Content-Length': '2' }, { 'Content-Length': '5' },
    { 'Content-Length': '4', 'Content-Encoding': 'gzip' },
  ]) {
    const events = [];
    response = new Response(Uint8Array.of(1, 2, 3, 4), { headers: { 'Content-Type': 'image/png', ...headers } });
    const file = await downloadMedia(source, (event) => events.push(event));
    assert.equal(file.type, 'image/png');
    assert.equal(events.at(-1).loaded, file.size);
    assert.equal(events.at(-1).total, undefined);
    assert(events.every(({ loaded, total }) => total === undefined || loaded <= total));
  }
});

test('进度限频，首帧、末帧和发现声明长度不足时即时更新', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const events = [];
  const report = stageProgress('convert', (event) => events.push(event), 6);
  report(1);
  now = 100;
  report(2);
  now = 200;
  report(3);
  report(4);
  report(5);
  report(6, true);
  assert.deepEqual(events.map((event) => event.loaded), [0, 1, 3, 6]);
  const download = stageProgress('download', (event) => events.push(event), 100);
  download(80);
  download(120);
  assert.deepEqual(events.at(-1), { stage: 'download', loaded: 120, total: undefined });
});

test('未订阅进度直接调用原生 blob，响应流中断时不返回残缺文件', async () => {
  const file = new Blob(['original']);
  assert.equal(await downloadBlob({ blob: async () => file }), file);
  const response = new Response(new ReadableStream({
    start(controller) { controller.error(new Error('断开连接')); },
  }));
  await assert.rejects(downloadBlob(response, () => {}), /断开连接/);
});

test('Pixiv 动图只统计帧包下载，转换阶段改用已编码的帧数', async (t) => {
  const url = 'https://www.pixiv.net/artworks/1234';
  const originalSrc = 'https://i.pximg.net/img-zip-ugoira/img/2022/09/04/23/54/19/1234_ugoira1920x1080.zip';
  const frames = ['000000.jpg', '000001.jpg'].map((file) => ({ file, delay: 100 }));
  const zip = zipSync(Object.fromEntries(frames.map(({ file }) => [file, Uint8Array.of(9)])));
  t.mock.method(globalThis, 'fetch', async (input) => input === originalSrc
    ? new Response(zip, { headers: { 'Content-Length': String(zip.length) } })
    : Response.json({ body: { originalSrc, frames } }));
  globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      return { canvas: this, drawImage() {}, getImageData: () => ({ data: Uint8ClampedArray.of(10, 0, 0, 255) }) };
    }
  };
  t.after(() => {
    delete globalThis.createImageBitmap;
    delete globalThis.OffscreenCanvas;
  });
  const events = [];
  const file = await downloadMedia({ kind: 'ugoira', id: '1234', pageUrl: url, url }, (event) => events.push(event));
  assert.equal(file.type, 'image/gif');
  assert.deepEqual(events, [
    { stage: 'download', loaded: 0, total: zip.length },
    { stage: 'download', loaded: zip.length, total: zip.length },
    { stage: 'convert', loaded: 0, total: 2 },
    { stage: 'convert', loaded: 1, total: 2 },
    { stage: 'convert', loaded: 2, total: 2 },
  ]);
});
