import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { z } from 'zod';
import type { components } from '../../../web/src/shared/api/schema';
import type { Runtime } from './host';
import { scopeSchema, type Search } from './tools';

type Status = components['schemas']['AiStatus'];
type Provider = Pick<Runtime, 'state'> & { search: Search };
const payload = z.union([
  z.strictObject({ text: z.string().trim().min(1).max(512), view: scopeSchema.optional() }),
  z.strictObject({ id: z.string().trim().min(1).max(128), view: scopeSchema.optional() }),
  z.strictObject({ image: z.base64().min(1).max(1398104), view: scopeSchema.optional() }),
]);

// 只有启动时注入凭证的本机 daemon 才能调用。只提供本机索引，不能跟随窗口路由到第三台设备。
export async function startAiBridge(provider: () => Provider | undefined) {
  const secret = randomBytes(32).toString('hex');
  const auth = Buffer.from('Bearer ' + secret);
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    const fail = (code: number) => {
      res.writeHead(code);
      res.end();
    };
    const json = (data: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    const token = Buffer.from(req.headers.authorization ?? '');
    if (
      req.headers.origin !== undefined ||
      req.headers.host !== '127.0.0.1:' + req.socket.localPort ||
      token.length !== auth.length ||
      !timingSafeEqual(token, auth)
    )
      return fail(403);
    try {
      const model = provider();
      const state = model?.state();
      if (req.method === 'GET' && req.url === '/status') {
        return json({ enabled: !!model, ready: !!state?.ready, progress: state?.progress } satisfies Status);
      }
      if (req.method !== 'POST' || req.url !== '/search') return fail(404);
      if (!model || !state?.ready) return fail(503);
      const size = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(size) || size <= 0 || size > 2 * 1024 * 1024) return fail(400);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = payload.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (model !== provider()) return fail(503);
      const { view, ...input } = data;
      const query = 'image' in input ? { image: Buffer.from(input.image, 'base64') } : input;
      if (
        'image' in query &&
        (query.image.length > 1024 * 1024 || query.image.toString('ascii', 0, 4) !== 'RIFF' || query.image.toString('ascii', 8, 12) !== 'WEBP')
      )
        return fail(400);
      try {
        const ids = await model.search(query, view);
        if (model !== provider()) return fail(503);
        json({ ids } satisfies components['schemas']['AiSearchResult']);
      } catch {
        fail(503);
      }
    } catch {
      fail(400);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw new Error('无法启动本机 AI 接口');
  return {
    env: { HAWK_AI_PORT: String(bound.port), HAWK_AI_TOKEN: secret },
    stop() {
      server.close();
      server.closeAllConnections();
    },
  };
}
