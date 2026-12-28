// 同一个临时 Chromium 配置关闭后重启。所有媒体和桌面端请求只访问本脚本的回环 HTTP 服务。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '../../hawk-app/node_modules/playwright-core/index.mjs';

const root = path.resolve(import.meta.dirname, '..');
const targetId = '0123456789abcdef';
const token = 'tasks-smoke';
const folderPath = '视频/断点续传';
let activeTarget = targetId;
let holdReceipt;
let context;
let popup;
let popupUrl;
const errors = [];
const clips = new Map();
const uploads = [];
const MiB = 1024 * 1024;
// 复用有效的 MP4 帧。free 盒内用不同的字节，重复、遗漏或乱序拼接都能被发现。
const free = randomBytes(10 * MiB + 73);
free.writeUInt32BE(free.length);
free.write('free', 4);
const video = Buffer.concat([await fs.readFile(path.join(root, '../hawk-daemon/internal/api/testdata/frame.mp4')), free]);

function serveVideo(clip, request, response) {
  const range = request.headers.range;
  const validator = request.headers['if-range'];
  clip.requests.push({ range, validator });
  if (clip.unavailable) {
    response.writeHead(503).end();
    return;
  }
  if (clip.forbidden) {
    response.writeHead(403).end();
    return;
  }
  const partial = range && (!validator || validator === clip.etag);
  const start = partial ? Number(/^bytes=(\d+)-$/.exec(range)?.[1]) : 0;
  assert(Number.isInteger(start) && start < video.length, '无效 Range ' + range);
  const headers = {
    'content-type': 'video/mp4',
    'content-length': video.length - start,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    etag: clip.etag,
  };
  if (partial) headers['content-range'] = 'bytes ' + start + '-' + (video.length - 1) + '/' + video.length;
  response.writeHead(partial ? 206 : 200, headers);
  if (clip.requests.length === 1) {
    // 保持第一条连接打开，等浏览器真正写入断点后再由测试触发暂停、断网或退出。
    clip.stream = response;
    response.write(video.subarray(0, 6 * MiB));
  } else {
    response.end(video.subarray(start));
  }
}

async function handle(request, response) {
  const clip = clips.get(request.url);
  if (clip && request.method === 'GET') return serveVideo(clip, request, response);
  const json = (body) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (request.method === 'GET' && request.url === '/integration/v1/status') {
    return json({ status: 'success', data: { target_id: activeTarget, token, label: '任务测试库' } });
  }
  assert.equal(request.method + ' ' + request.url, 'POST /integration/v1/items');
  assert.equal(activeTarget, targetId, '切库后不应发出任何上传');
  assert.equal(request.headers.authorization, 'Bearer ' + token);
  assert.equal(request.headers['x-hawk-target'], targetId);
  const form = await new Response(request, { headers: request.headers }).formData();
  const file = form.get('file');
  assert.equal(form.get('folder_path'), folderPath);
  assert.equal(file.type, 'video/mp4');
  assert.equal(file.size, video.length);
  assert(Buffer.from(await file.arrayBuffer()).equals(video), '断点恢复后的文件内容与原件不同');
  const website = form.get('website');
  assert(!uploads.includes(website), '重复入库 ' + website);
  uploads.push(website);
  if (website === holdReceipt) return;
  json({ status: 'success' });
}

const server = http.createServer((request, response) => {
  handle(request, response).catch((error) => {
    errors.push(error);
    response.destroy();
  });
});

async function chromiumExecutable() {
  const candidates = [process.env.CHROME_BIN, chromium.executablePath()];
  const browsers = path.resolve(root, '../hawk-app/.tmp/browsers');
  for await (const file of fs.glob('chromium-*/chrome-win64/chrome.exe', { cwd: browsers })) {
    candidates.push(path.join(browsers, file));
  }
  for (const file of candidates) {
    if (file && await fs.access(file).then(() => true, () => false)) return file;
  }
  throw new Error('未找到 Chromium，请安装 Playwright 的 Chromium 或设置 CHROME_BIN');
}

// 注入只影响临时副本。重启后的 service worker 在弹窗打开前即可访问测试源。
function redirectFetch(origin) {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === 'https://video.twimg.com') {
      return original(origin + url.pathname, input instanceof Request ? new Request(input, init) : init);
    }
    if (url.origin !== origin) throw new Error('意外的测试外访问 ' + url);
    return original(input, init);
  };
}

async function prepareExtension(extension) {
  const port = server.address().port;
  assert(port < 27401 || port > 27410);
  await fs.cp(path.join(root, '.output/chrome-mv3'), extension, { recursive: true });
  for await (const file of fs.glob('**/*.js', { cwd: extension })) {
    const location = path.join(extension, file);
    const source = await fs.readFile(location, 'utf8');
    let code = source.replaceAll(/\b(?:27401|27410)\b/g, String(port));
    if (file === 'background.js') {
      assert.notEqual(source, code, '未找到桌面端探测端口');
      code = '(' + redirectFetch + ')("http://127.0.0.1:' + port + '");\n' + code;
    }
    if (source !== code) await fs.writeFile(location, code);
  }
}

async function launch() {
  context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
    executablePath: await chromiumExecutable(),
    headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  if (!popupUrl) {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 15_000 });
    popupUrl = new URL('/popup.html', worker.url()).href;
  }
  popup = context.pages()[0] ?? await context.newPage();
  popup.setDefaultTimeout(10_000);
  popup.on('pageerror', (error) => errors.push(error));
}

async function openPopup() {
  await popup.goto(popupUrl);
  await popup.locator('#status[data-kind="ok"]').waitFor();
  assert.match(await popup.locator('#status').textContent(), /任务测试库/);
}

async function until(predicate, message) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (errors.length) throw errors[0];
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(message);
}

const card = (stage) => popup.locator('#progress .hawk-progress[data-stage="' + stage + '"]');
const act = (stage, action) => card(stage).locator('[data-action="' + action + '"]').click();

async function stored() {
  return popup.evaluate(async () => {
    // 在同一个只读事务里检查任务、断点和实际持久化的 Blob，不能只依赖进度条。
    function read(request) {
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    const db = await read(indexedDB.open('hawk-downloads'));
    try {
      const stores = ['jobs', 'checkpoints', 'chunks'];
      const transaction = db.transaction(stores);
      const [jobs, checkpoints, chunks] = await Promise.all(stores.map((name) => read(transaction.objectStore(name).getAll())));
      return { jobs, checkpoints, bytes: chunks.reduce((total, chunk) => total + chunk.size, 0), chunks: chunks.length };
    } finally {
      db.close();
    }
  });
}

async function expectClean() {
  await until(async () => {
    const state = await stored();
    return !state.jobs.length && !state.checkpoints.length && !state.chunks;
  }, '任务结束后未清理任务、断点或分块');
}

async function start(id, forbidden = false) {
  const path = '/ext_tw_video/' + id + '/pu/vid/avc1/1280x720/video.mp4';
  const source = { kind: 'x-video', url: 'https://video.twimg.com' + path, poster: '', pageUrl: 'https://x.com/artist/status/' + id };
  const clip = { ...source, etag: '"mp4-' + id + '"', requests: [], forbidden };
  clips.set(path, clip);
  // 从独立扩展页触发真实消息，浏览器关闭前不等待下载完成。
  await popup.evaluate((message) => { void chrome.runtime.sendMessage(message); },
    { type: 'hawk:save-media', source, targetId, folderPath });
  if (!forbidden) {
    await until(async () => {
      if (!clip.stream) return false;
      const state = await stored();
      const point = state.checkpoints.find((item) => item.url === source.url);
      return point?.loaded >= 4 * MiB && state.bytes >= point.loaded && point.validator === clip.etag;
    }, '未持久化有效的 4 MiB 视频分块 ' + source.pageUrl);
    await card('download').waitFor();
  }
  return clip;
}

function checkResumed(clip, expected) {
  assert.equal(clip.requests.length, 2, '续传应只请求一次剩余部分');
  const [initial, resumed] = clip.requests;
  assert.equal(initial.range, undefined);
  assert.equal(resumed.validator, clip.etag, 'If-Range 必须携带原始 ETag');
  assert.match(resumed.range, /^bytes=\d+-$/);
  const offset = Number(resumed.range.slice(6, -1));
  assert(offset >= 4 * MiB && offset <= 6 * MiB, '未从持久化分块继续下载');
  if (expected !== undefined) assert.equal(offset, expected);
}

const artifacts = path.join(root, '.tmp');
await fs.mkdir(artifacts, { recursive: true });
const tmp = await fs.mkdtemp(path.join(artifacts, 'tasks-smoke-'));
const extension = path.join(tmp, 'extension');
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await prepareExtension(extension);
  await launch();
  await openPopup();

  const cancelled = await start(98761);
  await act('download', 'cancel');
  await card('cancelled').waitFor();
  await expectClean();
  assert.deepEqual(uploads, []);
  console.log('PASS  取消下载后释放全部持久化数据');

  const paused = await start(98762);
  await act('download', 'pause');
  await card('paused').waitFor();
  await until(async () => (await stored()).jobs[0]?.state === 'paused', '暂停状态未持久化');
  const active = await start(98763);
  await popup.goto('about:blank');
  await context.close();
  await launch();
  // 不打开弹窗，先证明后台能主动恢复；已取消与手动暂停的任务不能跟着重启。
  await until(() => uploads.includes(active.pageUrl), '重启后未自动续传活动任务');
  await openPopup();
  await card('paused').waitFor();
  await until(async () => (await stored()).jobs.length === 1, '自动恢复完成后应只保留暂停任务');
  const pending = await stored();
  assert.equal(pending.jobs[0].state, 'paused');
  assert.equal(pending.checkpoints.length, 1);
  assert.equal(pending.checkpoints[0].url, paused.url);
  assert.equal(pending.bytes, pending.checkpoints[0].loaded);
  assert.equal(paused.requests.length, 1);
  assert.equal(cancelled.requests.length, 1);
  checkResumed(active);
  await act('paused', 'resume');
  await until(() => uploads.includes(paused.pageUrl), '点击继续后未入库');
  await card('done').waitFor();
  await expectClean();
  checkResumed(paused, pending.bytes);
  console.log('PASS  重启后自动续传活动任务，手动暂停保持不动，点继续后携带正确的 Range 和 If-Range');

  const interrupted = await start(98764);
  interrupted.stream.destroy();
  await card('retrying').waitFor();
  await until(() => uploads.includes(interrupted.pageUrl), '网络中断后未自动重试');
  await expectClean();
  checkResumed(interrupted);
  console.log('PASS  下载中断后自动重试，上传完整 MP4 且只入库一次');

  const denied = await start(98765, true);
  await card('error').filter({ hasText: '403' }).waitFor();
  assert.equal(denied.requests.length, 1, 'HTTP 403 不应自动重试');
  denied.forbidden = false;
  activeTarget = 'fedcba9876543210';
  await act('error', 'retry');
  await card('error').filter({ hasText: '素材库已切换' }).waitFor();
  assert.equal(uploads.length, 3);
  activeTarget = targetId;
  await act('error', 'retry');
  await until(() => uploads.includes(denied.pageUrl), '切回原素材库后重试未成功');
  await expectClean();
  assert.equal(denied.requests.length, 2);
  assert.deepEqual(uploads, [active.pageUrl, paused.pageUrl, interrupted.pageUrl, denied.pageUrl]);
  assert.deepEqual(errors, []);
  console.log('PASS  失败后可手动重试，切库阻止误投，切回原库保留原目录和来源');

  const waiting = await start(98766);
  waiting.unavailable = true;
  waiting.stream.destroy();
  await card('retrying').waitFor();
  await act('retrying', 'cancel');
  await expectClean();
  await delay(1200);
  assert.equal(waiting.requests.length, 1, '取消任务后不得触发下一次重试');
  console.log('PASS  取消正在等待重试的任务会中断计时并清空缓存');

  const offline = await start(98768);
  offline.unavailable = true;
  offline.stream.destroy();
  await card('error').filter({ hasText: '503' }).waitFor({ timeout: 15_000 });
  assert.equal(offline.requests.length, 4, '连续故障应在三次自动重试后停止');
  assert((await stored()).bytes >= 4 * MiB);
  await act('error', 'cancel');
  await expectClean();
  console.log('PASS  连续失败时三次自动重试后停止并保留断点');

  const unconfirmed = await start(98767);
  holdReceipt = unconfirmed.pageUrl;
  unconfirmed.stream.end(video.subarray(6 * MiB));
  await until(() => uploads.includes(holdReceipt), '等待桌面端收到文件超时');
  await card('save').waitFor();
  assert.equal(await card('save').locator('button').count(), 0);
  await popup.goto('about:blank');
  await context.close();
  await launch();
  await openPopup();
  await card('error').filter({ hasText: '未收到确认' }).waitFor();
  assert.equal((await stored()).checkpoints[0].complete, true);
  await act('error', 'cancel');
  await expectClean();
  assert.equal(unconfirmed.requests.length, 1);
  assert.equal(uploads.length, 5);
  assert.deepEqual(errors, []);
  console.log('PASS  入库回执丢失时提示先检查素材库，重启后不自动重放写入，移除后清空完整缓存');
} catch (error) {
  if (popup && !popup.isClosed()) console.error(await popup.locator('#progress').allTextContents().catch(() => []));
  throw errors[0] ?? error;
} finally {
  await context?.close();
  server.close();
  server.closeAllConnections();
  assert.equal(path.dirname(tmp), artifacts);
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
}
