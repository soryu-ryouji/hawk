// 真实 FFmpeg + daemon 视频链路冒烟：probe、海报、Range、播放会话。
// 用法：node tools/video-smoke.mjs [--keep]
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(root, 'tools', '.tmp');
const work = path.join(tmpRoot, 'video-smoke');
if (path.dirname(work) !== tmpRoot) throw new Error('invalid smoke workdir');
const keep = process.argv.includes('--keep');
const tools = process.env.HAWK_MEDIA_TOOLS_DIR ?? path.join(tmpRoot, 'ffmpeg-9.1', 'ffmpeg-9.1-essentials_build', 'bin');
const ext = process.platform === 'win32' ? '.exe' : '';
const ffmpeg = path.join(tools, `ffmpeg${ext}`);
const ffprobe = path.join(tools, `ffprobe${ext}`);
const daemon = path.join(root, 'hawk-daemon', `hawk-daemon${ext}`);
for (const file of [ffmpeg, ffprobe, daemon]) {
  if (!fs.existsSync(file)) throw new Error(`缺少 ${file}；先构建 daemon 并运行 tools/fetch-ffmpeg.ps1`);
}

fs.rmSync(work, { recursive: true, force: true });
const library = path.join(work, 'library');
fs.mkdirSync(library, { recursive: true });
const identity = path.join(work, 'identity');
const cache = path.join(work, 'cache');
const log = fs.createWriteStream(path.join(work, 'daemon.log'));
const token = 'video-smoke-admin-token';
let child;
let exit;

function run(command, args) {
  return new Promise((resolve, reject) => {
    const process = spawn(command, args, { stdio: 'inherit' });
    process.once('error', reject);
    process.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`${path.basename(command)} exit ${code}`)));
  });
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function request(base, method, route, body, headers = {}) {
  const response = await fetch(base + route, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let envelope;
  try { envelope = text ? JSON.parse(text) : null; } catch { envelope = null; }
  return { response, envelope, text };
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const sample = path.join(library, 'sample.mp4');
  await run(ffmpeg, [
    '-nostdin', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=44100',
    '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', sample,
  ]);
  fs.writeFileSync(path.join(library, 'future.glb'), 'glTF-smoke');
  // 初始扫描跳过最近修改的文件，模拟已稳定落盘的素材后再启动 daemon。
  await sleep(1200);

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  child = spawn(daemon, [
    'local', library, '--port', String(port), '--identity-dir', identity, '--cache-parent', cache,
  ], {
    env: { ...process.env, HAWK_ADMIN_TOKEN: token, HAWK_FFMPEG: ffmpeg, HAWK_FFPROBE: ffprobe },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  exit = new Promise((resolve) => child.once('exit', resolve));

  let ready = false;
  for (let i = 0; i < 600 && !ready; i++) {
    const { response, envelope } = await request(base, 'GET', '/api/v1/app/startup').catch(() => ({ response: null, envelope: null }));
    if (response?.ok && envelope?.data?.status === 'ready') ready = true;
    else if (envelope?.data?.status === 'error') throw new Error(envelope.data.message);
    else await sleep(200);
  }
  assert(ready, 'daemon 启动超时');

  let item;
  let lastItems = [];
  let thumbnailReady = false;
  for (let i = 0; i < 300; i++) {
    const { response, envelope } = await request(base, 'POST', '/api/v1/item/list', { limit: 100 });
    assert(response.ok && envelope?.status === 'success', `item/list 失败：${response.status}`);
    lastItems = envelope.data.items;
    item = lastItems.find((entry) => entry.path === 'sample.mp4');
    if (!item) {
      await sleep(200);
      continue;
    }
    assert(item.resource_kind === 'video', `sample.mp4 未识别为 video：${JSON.stringify(envelope.data.items)}`);
    assert(envelope.data.items.find((entry) => entry.path === 'future.glb')?.resource_kind === 'model', 'GLB 未识别为 model');
    const thumb = await fetch(`${base}/api/v1/item/thumbnail?id=${encodeURIComponent(item.id)}&size=512`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (thumb.ok && thumb.headers.get('content-type') === 'image/webp') {
      thumbnailReady = true;
      break;
    }
    await sleep(200);
  }
  assert(thumbnailReady, `视频海报生成超时；item=${JSON.stringify(item)} items=${JSON.stringify(lastItems)}`);
  assert(item.media?.status === 'ready', '视频 media 未就绪');
  assert(Math.abs(item.media.duration_ms - 2000) <= 100, `视频时长错误：${item.media.duration_ms}`);
  assert(item.media.video_codec === 'h264', `视频编码错误：${item.media.video_codec}`);
  assert(item.media.audio_codec === 'aac' && item.media.has_audio, '音轨信息错误');
  assert(item.width === 640 && item.height === 360, `显示尺寸错误：${item.width}x${item.height}`);

  const filePath = `/api/v1/item/file?id=${encodeURIComponent(item.id)}&path=${encodeURIComponent(item.path)}`;
  const head = await fetch(base + filePath, { method: 'HEAD', headers: { authorization: `Bearer ${token}` } });
  assert(head.status === 200 && head.headers.get('content-type')?.startsWith('video/mp4'), 'HEAD/MIME 错误');
  assert(head.headers.get('accept-ranges') === 'bytes', '缺少 Accept-Ranges');
  const range = await fetch(base + filePath, { headers: { authorization: `Bearer ${token}`, range: 'bytes=100-199' } });
  const bytes = Buffer.from(await range.arrayBuffer());
  const original = fs.readFileSync(sample).subarray(100, 200);
  assert(range.status === 206 && bytes.equals(original), 'Range 字节不一致');
  assert(range.headers.get('content-range') === `bytes 100-199/${fs.statSync(sample).size}`, 'Content-Range 错误');

  const playback = await request(base, 'POST', '/api/v1/item/playback', { id: item.id, path: item.path });
  assert(playback.response.ok && playback.envelope?.data?.url, `playback 创建失败：${playback.text}`);
  const playbackURL = new URL(playback.envelope.data.url, `${base}/api/v1/`);
  assert(!playbackURL.searchParams.has('token') && playbackURL.searchParams.has('playback'), '播放 URL 凭证形式错误');
  const played = await fetch(playbackURL, { headers: { range: 'bytes=0-99' } });
  assert(played.status === 206, `播放会话 Range 失败：${played.status}`);
  const ticket = playbackURL.searchParams.get('playback');
  const released = await request(base, 'DELETE', `/api/v1/item/playback/${encodeURIComponent(ticket)}`);
  assert(released.response.ok, `播放会话释放失败：${released.text}`);
  const revoked = await fetch(playbackURL);
  assert(revoked.status === 401, `释放后的播放会话仍可用：${revoked.status}`);

  console.log('视频冒烟通过：resource_kind、probe、海报、HEAD、Range、playback 创建/释放均正常。');
} catch (error) {
  console.error(error);
  if (fs.existsSync(path.join(work, 'daemon.log'))) console.error(fs.readFileSync(path.join(work, 'daemon.log'), 'utf8').slice(-12000));
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    const done = exit;
    child.kill();
    await done;
  }
  log.end();
  if (!keep && process.exitCode !== 1) fs.rmSync(work, { recursive: true, force: true });
  else console.log(`冒烟产物：${work}`);
}
