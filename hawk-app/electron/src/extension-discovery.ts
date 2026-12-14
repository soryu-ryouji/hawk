import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { components } from '../../web/src/shared/api/schema';
import type { ConnectionDescriptor } from './ipc-contract';

/** 无本地库时仅提供插件发现入口。每次查询都读当前连接，不缓存目标、不代理素材请求。 */
export function listenForExtension(port: number, current: () => ConnectionDescriptor | null): Server {
  let token = '';
  let expires = 0;
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    function reject(status: number, message: string) {
      res.writeHead(status).end(JSON.stringify({ status: 'error', error: { message } }));
    }

    // 固定环回 Host，拒绝普通网页的跨源请求，所有响应均不开放 CORS。
    const host = req.headers.host;
    const origin = req.headers.origin;
    if (host !== `127.0.0.1:${req.socket.localPort}` && host !== `localhost:${req.socket.localPort}`) {
      return reject(403, '仅支持本机访问');
    }
    if (origin && !/^(chrome|moz|safari-web)-extension:\/\//.test(origin)) {
      return reject(403, '不支持网页跨源访问');
    }
    if (req.method !== 'GET') {
      return reject(405, '仅支持 GET');
    }
    if (req.url === '/api/v1/app/admin-token') {
      if (Date.now() >= expires) {
        token = randomBytes(32).toString('hex');
        expires = Date.now() + 30 * 60_000;
      }
      const body: components['schemas']['AdminTokenResponse'] = { status: 'success', data: token };
      return res.end(JSON.stringify(body));
    }
    if (req.url !== '/api/v1/app/connection') {
      return reject(404, '未知接口');
    }
    if (!token || Date.now() >= expires || req.headers.authorization !== `Bearer ${token}`) {
      return reject(401, '集成凭证已失效');
    }
    const target = current();
    if (target?.kind !== 'lan') {
      return reject(503, '请先在 hawk 中连接素材库');
    }
    const { api_base, credential, label } = target;
    const body: components['schemas']['Envelope_AppConnectionDto'] = {
      status: 'success',
      data: { mode: 'lan', api_base, credential, label },
    };
    res.end(JSON.stringify(body));
  });
  return server.listen(port, '127.0.0.1');
}
