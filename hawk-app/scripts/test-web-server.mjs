// Web 测试共享真实 daemon、独立素材库与浏览器登录流程。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** 纯色 PNG（8-bit truecolor，免第三方库；panorama/portrait 尺寸对齐移动端的溢出场景） */
export function solidPng(width, height, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function resolveServer() {
  if (process.env.HAWK_DAEMON_EXE) {
    return process.env.HAWK_DAEMON_EXE;
  }
  // Go 构建产物：hawk-daemon/hawk-daemon(.exe)
  const exe = process.platform === 'win32' ? 'hawk-daemon.exe' : 'hawk-daemon';
  const candidates = [
    path.resolve(root, '..', 'hawk-daemon', exe),
    path.resolve(root, '..', 'hawk-daemon', 'bin', exe),
    path.resolve(root, 'resources', 'hawk-daemon', exe),
  ];
  const bin = candidates.find((p) => fs.existsSync(p));
  if (!bin) throw new Error('请先构建 hawk-daemon 或设置 HAWK_DAEMON_EXE');
  return bin;
}

export function probeFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// 浏览器端到端测试走真实的 LAN Web 端口和临时访问密钥，管理员操作只在测试进程内执行。
async function enableTestWeb(base, adminToken) {
  async function call(method, path, body) {
    const response = await fetch(base + '/api/v1/' + path, {
      method,
      headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok || result.status !== 'success') throw new Error(result.error?.message ?? '无法启用 Web 测试');
    return result.data;
  }
  const key = await call('POST', 'app/lan/device-keys', { label: 'Web smoke' });
  const port = await probeFreePort();
  let peerPort = await probeFreePort();
  while (peerPort === port) peerPort = await probeFreePort();
  const settings = await call('PUT', 'app/lan', { enabled: true, port, peer_enabled: false, peer_port: peerPort });
  if (!settings.active) throw new Error(settings.error || 'Web 服务未启动');
  const setLock = (dimension, name, password) => call('POST', 'lock/set', { dimension, name, password });
  return { url: 'http://127.0.0.1:' + settings.port + '/', accessKey: key.access_key, setLock };
}

export async function startTestWeb(images, folders = [], daemonEnv = {}) {
  const command = daemonEnv.HAWK_DAEMON_EXE ?? resolveServer();
  const temp = path.join(root, '.tmp');
  fs.mkdirSync(temp, { recursive: true });
  const dir = fs.mkdtempSync(path.join(temp, 'web-test-'));
  const library = path.join(dir, 'library');
  fs.mkdirSync(library);
  for (const folder of folders) fs.mkdirSync(path.join(library, folder));
  // 扫描器会跳过最近一秒仍可能在写入的文件。
  const mtime = new Date(Date.now() - 5000);
  for (const [name, width, height, rgb] of images) {
    const filename = path.join(library, name);
    fs.writeFileSync(filename, solidPng(width, height, rgb));
    fs.utimesSync(filename, mtime, mtime);
  }

  const port = await probeFreePort();
  const token = randomBytes(32).toString('hex');
  const base = 'http://127.0.0.1:' + port;
  const server = spawn(
    command,
    [
      'local',
      library,
      '--port',
      String(port),
      '--web-dist',
      path.join(root, 'web', 'dist'),
      '--identity-dir',
      path.join(dir, 'identity'),
      '--cache-parent',
      path.join(dir, 'cache'),
    ],
    { env: { ...process.env, ...daemonEnv, HAWK_ADMIN_TOKEN: token }, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] },
  );

  const closed = once(server, 'close');
  async function close() {
    server.kill();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  try {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (server.exitCode !== null) throw new Error('daemon 启动失败');
      const response = await fetch(base + '/health').catch(() => null);
      if (response?.ok) {
        const { url, accessKey, setLock } = await enableTestWeb(base, token);
        async function login(page) {
          await page.goto(url);
          await page.locator('.connect-card input').fill(accessKey);
          await page.locator('.connect-card button').click();
          await page.locator('.app').waitFor();
        }
        return { login, close, accessKey, setLock, library };
      }
      await delay(200);
    }
    throw new Error('等待 daemon 就绪超时');
  } catch (error) {
    await close();
    throw error;
  }
}
