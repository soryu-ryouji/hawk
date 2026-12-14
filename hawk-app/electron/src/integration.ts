import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { json } from 'node:stream/consumers';
import type { components } from '../../web/src/shared/api/schema';
import type { ConnectionDescriptor } from './ipc-contract';

type Schema = components['schemas'];
type Target = ConnectionDescriptor & { id: string };
type Current = () => Target | null;

function targetId(target: Target): string {
  // 区分同一 daemon 端口打开的不同库。插件缓存中不保存磁盘路径或设备地址。
  return createHash('sha256')
    .update(target.kind + ':' + target.id)
    .digest('hex');
}

function fail(res: ServerResponse, status: number, message: string) {
  res.writeHead(status).end(JSON.stringify({ status: 'error', error: { message } }));
}

// 保留插件字段白名单，丢弃外部提供的文件名，统一由 daemon 按内容识别图像与命名。
async function readBody(req: IncomingMessage, item: boolean): Promise<FormData | Schema['IntegrationFolder'] | null> {
  const length = Number(req.headers['content-length']);
  if (!(length > 0 && length <= (item ? 256 * 1024 * 1024 : 8192))) return null;
  const contentType = req.headers['content-type'] ?? '';
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  if (!item) {
    if (mediaType !== 'application/json') return null;
    const body = await json(req).catch(() => null);
    return body && typeof body === 'object' && 'name' in body && typeof body.name === 'string' && Object.keys(body).length === 1 ? { name: body.name } : null;
  }
  if (mediaType !== 'multipart/form-data') return null;
  const form = await new Response(req, { headers: { 'Content-Type': contentType } }).formData().catch(() => null);
  if (!form) return null;
  const upload = new FormData();
  for (const [key, value] of form) {
    if (upload.has(key)) return null;
    if (key === 'file' && typeof value !== 'string' && value.size > 0) {
      upload.append(key, value, 'blob');
    } else if ((key === 'website' || key === 'folder_path') && typeof value === 'string') {
      upload.append(key, value);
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
    const body = status || list ? undefined : await readBody(req, item);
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
    const upstream = await fetch(target.api_base + '/api/v1' + path, {
      method: req.method,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Bearer ' + target.credential, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
    const result = (await upstream.json()) as { status: string; data?: Schema['FolderNode']; error?: { message?: string } };
    if (!upstream.ok || result.status !== 'success') {
      return fail(res, upstream.ok ? 502 : upstream.status, result.error?.message || '素材库请求失败');
    }
    res.end(JSON.stringify(list ? { status: 'success', data: result.data } : { status: 'success' }));
  }
  return createServer((req, res) => {
    void handle(req, res).catch(() => fail(res, 502, '无法连接当前素材库，请检查 hawk 的连接状态'));
  });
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
