import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { rememberOriginal } from './remote-cache';
import { openAsBlob } from 'node:fs';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { getMultipartBoundary, MaxTotalSizeExceededError, MultipartParseError, parseMultipartStream } from '@remix-run/multipart-parser/future';
import type { components } from '../../web/src/shared/api/schema';
import type { ConnectionDescriptor } from './ipc-contract';

type Schema = components['schemas'];
type Target = ConnectionDescriptor & { id: string };
type Current = () => Target | null;

const textLimit = 1024 ** 2;

function targetId(target: Target): string {
  // 区分同一 daemon 端口打开的不同库。插件缓存中不保存磁盘路径或设备地址。
  return createHash('sha256')
    .update(target.kind + ':' + target.id)
    .digest('hex');
}

function fail(res: ServerResponse, status: number, message: string) {
  res.writeHead(status).end(JSON.stringify({ status: 'error', error: { message } }));
}

async function readBody(req: IncomingMessage, directory?: string): Promise<FormData | Schema['IntegrationFolder'] | null> {
  const length = Number(req.headers['content-length']);
  if (!(length > 0)) return null;
  const contentType = req.headers['content-type'] ?? '';
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  if (!directory) {
    if (mediaType !== 'application/json' || length > 8192) return null;
    const body = await json(req).catch(() => null);
    return body && typeof body === 'object' && 'name' in body && typeof body.name === 'string' && Object.keys(body).length === 1 ? { name: body.name } : null;
  }
  if (mediaType !== 'multipart/form-data') return null;
  const boundary = getMultipartBoundary(contentType);
  if (!boundary) return null;
  // 逐段暂存，避免 formData() 把整个视频读入主进程内存。提前拒绝非法字段时保留连接以返回错误。
  const stream = ReadableStream.from(req.iterator({ destroyOnReturn: false }));
  const upload = new FormData();
  let remaining = textLimit;
  for await (const part of parseMultipartStream(stream, { boundary, maxFileSize: Infinity, maxTotalSize: Infinity, maxParts: 3 })) {
    const key = part.name;
    if (!key || upload.has(key) || !/^form-data\s*;/i.test(part.headers['content-disposition'] ?? '')) return null;
    if (key === 'file' && part.filename !== undefined) {
      const path = join(directory, 'blob');
      await writeFile(path, part, { flag: 'wx' });
      const file = await openAsBlob(path);
      if (!file.size) return null;
      upload.append(key, file, 'blob');
    } else if ((key === 'website' || key === 'folder_path') && !part.isFile) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of part) {
        remaining -= chunk.byteLength;
        if (remaining < 0) throw new MaxTotalSizeExceededError(textLimit);
        chunks.push(chunk);
      }
      upload.append(key, Buffer.concat(chunks).toString('utf8'));
    } else {
      return null;
    }
  }
  return upload.has('file') ? upload : null;
}

function createIntegrationServer(current: Current): Server {
  let token = '';
  let expires = 0;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const { host, origin } = req.headers;
    if (host !== `127.0.0.1:${req.socket.localPort}` && host !== `localhost:${req.socket.localPort}`) {
      return fail(res, 403, '仅支持本机访问');
    }
    if (origin && !/^(chrome|moz|safari-web)-extension:\/\//.test(origin)) {
      return fail(res, 403, '不支持网页跨源访问');
    }
    const route = req.method + ' ' + req.url;
    const status = route === 'GET /integration/v1/status';
    const list = route === 'GET /integration/v1/folders';
    const item = route === 'POST /integration/v1/items';
    if (!status && !list && !item && route !== 'POST /integration/v1/folders') return fail(res, 404, '未知接口');
    if (!status && (!token || Date.now() >= expires || req.headers.authorization !== 'Bearer ' + token)) {
      return fail(res, 401, '插件凭证已失效，请重新操作');
    }
    await using directory = item ? await mkdtempDisposable(join(tmpdir(), 'hawk-upload-')) : null;
    const body = status || list ? undefined : await readBody(req, directory?.path);
    if (res.destroyed) return;
    if (body === null) return fail(res, 400, '插件请求参数或长度无效');

    // 接收完请求再核对目标。此后只向本次确定的地址发送一次，切库不会重放写入。
    const target = current();
    if (!target) return fail(res, 503, '请先在 hawk 中打开素材库或等待连接恢复');
    const target_id = targetId(target);
    if (status) {
      if (Date.now() >= expires) {
        token = randomBytes(32).toString('hex');
        expires = Date.now() + 30 * 60_000;
      }
      const reply: Schema['IntegrationStatusResponse'] = { status: 'success', data: { token, target_id, label: target.label } };
      return res.end(JSON.stringify(reply));
    }
    if (req.headers['x-hawk-target'] !== target_id) return fail(res, 409, '素材库已切换，请重新选择保存位置');
    const path = list ? '/folder/list' : item ? '/item/upload' : '/folder/create';
    // 转发期间本机连接不再收数据。取消接收阶段的空闲计时，改为跟随插件断开而中止。
    const transfer = item ? new AbortController() : null;
    if (transfer) {
      req.setTimeout(0);
      res.once('close', () => transfer.abort());
    }
    const upstream = await fetch(target.api_base + '/api/v1' + path, {
      method: req.method,
      redirect: 'error',
      signal: transfer?.signal ?? AbortSignal.timeout(30_000),
      headers: { Authorization: 'Bearer ' + target.credential, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
    const result = (await upstream.json()) as {
      status: string;
      data?: Schema['FolderNode'] | Schema['ItemAddResponse'];
      error?: { code?: string; message?: string };
    };
    if (!upstream.ok || result.status !== 'success') {
      // 扩展不持有窗口的内容锁票据。不能据此断言文件已写到用户此次选择的目录。
      if (item && upstream.status === 403 && result.error?.code === 'LOCKED') {
        return fail(res, 403, '内容已锁定，可能已收藏相同素材。请在 Hawk 解锁后检查素材库和回收站。扩展不共享桌面解锁状态。');
      }
      return fail(res, upstream.ok ? 502 : upstream.status, result.error?.message || '素材库请求失败');
    }
    if (item && directory && target.remote && result.data && 'item' in result.data && result.data.item) {
      const { id, path } = result.data.item;
      await rememberOriginal(target, id, path, join(directory.path, 'blob')).catch(() => {});
    }
    res.end(JSON.stringify(list ? { status: 'success', data: result.data } : { status: 'success' }));
  }
  // 正在传输的上传不设总时长，仅回收长时间没有数据的连接。
  return createServer({ requestTimeout: 0, headersTimeout: 60_000 }, (req, res) => {
    void handle(req, res).catch((error) => {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof MaxTotalSizeExceededError) return fail(res, 413, '上传文本字段合计超过 1 MiB');
      if (error instanceof MultipartParseError) return fail(res, 400, '插件请求参数或长度无效');
      if (error?.syscall && error.path) return fail(res, 500, '暂存上传文件失败，请检查系统临时目录的空间和权限');
      fail(res, 502, '无法连接当前素材库，请检查 hawk 的连接状态');
    });
  }).setTimeout(60_000);
}

/** 独立环回端口，避免和本机 daemon、局域网默认端口抢占。 */
export async function startIntegration(daemonPort: number, current: Current): Promise<Server> {
  for (let port = 27401; port <= 27410; port++) {
    if (port === daemonPort) continue;
    const server = createIntegrationServer(current);
    try {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      return server;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('本机插件端口 27401–27410 均不可用');
}
