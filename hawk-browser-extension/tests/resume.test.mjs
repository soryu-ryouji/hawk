import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { downloadMedia } from '../lib/download.ts';
import { pixivPages } from '../lib/originals.ts';
import { isRetryable } from '../lib/resume.ts';

const clip = {
  kind: 'x-video', poster: '', pageUrl: 'https://x.com/user/status/56789',
  url: 'https://video.twimg.com/ext_tw_video/12345/pu/vid/avc1/1280x720/hd.mp4',
};
const bytes = Buffer.from('0000ftypisom0123456789');
const etag = '"first"';
const type = 'video/mp4';

function memoryCache(point, initial) {
  return {
    checkpoint: point,
    chunks: initial ? [new Blob([initial])] : [],
    async append(chunk, checkpoint) {
      assert.equal(checkpoint.loaded, (this.checkpoint?.loaded ?? 0) + chunk.size);
      this.chunks.push(chunk);
      this.checkpoint = checkpoint;
    },
    async reset() {
      this.checkpoint = undefined;
      this.chunks = [];
    },
    async file() {
      assert(this.checkpoint.complete);
      return new Blob(this.chunks, { type: this.checkpoint.type });
    },
  };
}

const run = (cache, onProgress, signal = new AbortController().signal) => downloadMedia(clip, onProgress, { cache, signal });

test('暂停时写入 4 MiB 分块和尾块，按验证值续传，上传重试直接复用完整文件', async (t) => {
  const cache = memoryCache();
  const abort = new AbortController();
  const prefix = Buffer.concat([bytes, Buffer.alloc(4 * 1024 ** 2, 3)]);
  const total = prefix.length + 3;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, clip.url);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    calls.push(headers);
    if (calls.length === 1) {
      assert(init.signal instanceof AbortSignal);
      return new Response(prefix, { headers: { etag, 'Content-Type': type, 'Content-Length': String(total) } });
    }
    return new Response(Buffer.from('end'), { status: 206, headers: {
      etag, 'Content-Range': 'bytes ' + prefix.length + '-' + (total - 1) + '/' + total, 'Content-Length': '3',
    } });
  });
  await assert.rejects(run(cache, ({ loaded }) => { if (loaded > 0) abort.abort(); }, abort.signal), { name: 'AbortError' });
  assert.deepEqual(cache.chunks.map((part) => part.size), [4 * 1024 ** 2, bytes.length]);
  assert.equal(cache.checkpoint.complete, false);
  const progress = [];
  const video = await run(cache, (event) => progress.push(event));
  assert.equal(calls[1].get('Range'), 'bytes=' + prefix.length + '-');
  assert.equal(calls[1].get('If-Range'), etag);
  assert.deepEqual(progress[0], { stage: 'download', loaded: prefix.length, total });
  assert.equal(progress.at(-1).loaded, total);
  assert(Buffer.from(await video.bytes()).equals(Buffer.concat([prefix, Buffer.from('end')])));
  assert.equal((await run(cache)).size, total);
  assert.equal(calls.length, 2);
});

test('服务器忽略 Range 或返回无效分段时只使用完整的新响应', async (t) => {
  const point = { url: clip.url, type, validator: etag, loaded: 3, total: 6 };
  const valid = { etag, 'Content-Range': 'bytes 3-5/6', 'Content-Length': '3' };
  let partial;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_, { headers }) => {
    calls.push(new Headers(headers).get('Range'));
    if (calls.length === 1 && partial) return partial;
    return new Response(bytes, { headers: { etag: '"new"' } });
  });
  for (partial of [
    null, new Response(null, { status: 416 }),
    ...[
      { etag: '"new"' }, { etag: 'W/"first"' }, { 'Content-Encoding': 'gzip' },
      { 'Content-Range': 'bytes 2-5/6' }, { 'Content-Range': 'bytes 3-4/6' },
      { 'Content-Range': 'bytes 3-5/*' }, { 'Content-Range': 'bytes 3-6/7' },
      { 'Content-Length': '4' }, { 'Content-Type': 'multipart/byteranges' },
    ].map((changed) => new Response(Buffer.from('bad'), { status: 206, headers: { ...valid, ...changed } })),
  ]) {
    calls.length = 0;
    const cache = memoryCache(point, 'old');
    const file = await run(cache);
    assert.deepEqual(calls, partial ? ['bytes=3-', null] : ['bytes=3-']);
    assert.equal(await file.text(), bytes.toString());
    assert.equal(cache.chunks.length, 1);
  }
});

test('断网保存已收字节，无强验证值、压缩或明确不支持续传时重新下载', async (t) => {
  const modified = 'Mon, 21 Dec 2026 10:00:00 GMT';
  const date = 'Mon, 21 Dec 2026 11:00:00 GMT';
  let initial;
  let request;
  t.mock.method(globalThis, 'fetch', async (_, { headers }) => {
    request = new Headers(headers);
    if (!initial) return new Response(bytes);
    const body = new ReadableStream({
      pull(controller) {
        if (this.sent) return controller.error(new TypeError('connection lost'));
        this.sent = true;
        controller.enqueue(bytes.subarray(0, 8));
      },
    });
    return new Response(body, { headers: initial });
  });
  for (const [headers, validator] of [
    [{ 'Last-Modified': modified, date }, modified],
    [{ 'Last-Modified': modified, date: modified }], [{ 'Last-Modified': modified }],
    [{ etag: 'W/"first"', 'Last-Modified': modified, date }],
    [{ etag, 'Accept-Ranges': 'none' }], [{ etag, 'Content-Encoding': 'br' }], [{}],
  ]) {
    const cache = memoryCache();
    initial = headers;
    await assert.rejects(run(cache), isRetryable);
    assert.equal(cache.checkpoint.loaded, 8);
    assert.equal(cache.checkpoint.validator, validator);
    initial = null;
    await run(cache);
    assert.equal(request.get('If-Range'), validator ?? null);
    assert.equal(request.get('Range'), validator ? 'bytes=8-' : null);
  }
});

test('拒绝残缺、越界和错误格式，坏的完整缓存不能阻止重新下载', async (t) => {
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  const cache = memoryCache();
  response = new Response(bytes, { headers: { etag, 'Content-Length': String(bytes.length + 3) } });
  await assert.rejects(run(cache), isRetryable);
  assert(!cache.checkpoint.complete);
  response = new Response('xx', { status: 206, headers: {
    etag, 'Content-Range': 'bytes ' + bytes.length + '-' + (bytes.length + 2) + '/' + (bytes.length + 3),
  } });
  await assert.rejects(run(cache), isRetryable);
  assert(!cache.checkpoint.complete);
  response = new Response(bytes, { headers: { 'Content-Length': '1' } });
  await assert.rejects(run(cache), /长度/);
  response = new Response('not an mp4');
  await assert.rejects(run(cache), /MP4/);
  assert.equal(cache.checkpoint, undefined);
  response = new Response(bytes);
  assert.equal((await run(cache)).size, bytes.length);
});

test('不使用断点缓存时也拒绝带范围的 200，压缩传输不混用两种长度', async (t) => {
  let headers = { 'Content-Range': 'bytes 0-21/88' };
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, { headers }));
  await assert.rejects(downloadMedia(clip));
  headers = { 'Content-Encoding': 'gzip', 'Content-Length': '3' };
  assert.equal((await downloadMedia(clip)).size, bytes.length);
});

test('只重试网络中断、超时、限流及暂时性的服务端错误', async (t) => {
  let status;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!status) throw new TypeError('Failed to fetch');
    return new Response(null, { status });
  });
  for (status of [0, 408, 429, 500, 502, 503, 504]) await assert.rejects(run(memoryCache()), isRetryable);
  for (status of [206, 401, 403, 404, 501]) await assert.rejects(run(memoryCache()), (error) => !isRetryable(error));
  assert(isRetryable(new DOMException('timeout', 'TimeoutError')));
  for (const error of [new SyntaxError(), new TypeError(), new DOMException('stop', 'AbortError')]) assert(!isRetryable(error));
});

test('视频仅在连续 60 秒无响应时超时，可持续下载并保留超时前的尾块', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  let waiting = true;
  let stream;
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    if (waiting) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    return new Response(new ReadableStream({ start(controller) { stream = controller; } }), { headers: { etag } });
  });
  const timeout = (error) => error.name === 'TimeoutError' && isRetryable(error);
  const noHeaders = run(memoryCache());
  await settle();
  t.mock.timers.tick(60_000);
  await assert.rejects(noHeaders, timeout);
  waiting = false;
  const cache = memoryCache();
  const interrupted = run(cache);
  await settle();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(45_000);
    stream.enqueue(bytes);
    await settle();
  }
  t.mock.timers.tick(60_000);
  await assert.rejects(interrupted, timeout);
  assert.equal(cache.checkpoint.loaded, 3 * bytes.length);
  assert(!cache.checkpoint.complete);
});

test('原图过滤登录页，命中完整 PNG 缓存时不再尝试 JPEG 或重新下载', async (t) => {
  const source = { kind: 'image', pageUrl: clip.pageUrl, url: 'https://pbs.twimg.com/media/ABC?format=webp&name=small' };
  const options = { cache: memoryCache(), signal: new AbortController().signal };
  let valid = false;
  const request = t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(init.credentials, 'omit');
    assert(init.signal instanceof AbortSignal);
    if (input.includes('format=jpg')) return new Response(null, { status: 404 });
    return new Response('image', { headers: { 'Content-Type': valid ? 'image/png' : 'text/html' } });
  });
  await assert.rejects(downloadMedia(source, undefined, options), /原图/);
  assert.equal(options.cache.checkpoint, undefined);
  valid = true;
  assert.equal((await downloadMedia(source, undefined, options)).type, 'image/png');
  assert.equal((await downloadMedia(source, undefined, options)).type, 'image/png');
  assert.equal(request.mock.callCount(), 4);
});

test('Pixiv 原图和动图转换均响应中止，恢复时复用帧包', async (t) => {
  const url = 'https://www.pixiv.net/artworks/1234';
  const source = { kind: 'ugoira', id: '1234', pageUrl: url, url };
  const originalSrc = 'https://i.pximg.net/img-zip-ugoira/img/2022/09/04/23/54/19/1234_ugoira1920x1080.zip';
  const frames = ['000000.jpg', '000001.jpg'].map((file) => ({ file, delay: 100 }));
  const zip = zipSync(Object.fromEntries(frames.map(({ file }) => [file, Uint8Array.of(9)])));
  let archives = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert(init.signal instanceof AbortSignal);
    if (input !== originalSrc) return Response.json({ body: { originalSrc, frames } });
    archives++;
    return new Response(zip);
  });
  const image = 'https://i.pximg.net/img-original/img/2025/02/13/01/02/03/1234_p0.png';
  await assert.rejects(pixivPages(image, url, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 0);
  const cache = memoryCache();
  for (let i = 0; i < 2; i++) {
    const abort = new AbortController();
    await assert.rejects(downloadMedia(source, ({ stage }) => {
      if (stage === 'convert') abort.abort();
    }, { cache, signal: abort.signal }), { name: 'AbortError' });
    assert(cache.checkpoint.complete);
  }
  assert.equal(archives, 1);
});
