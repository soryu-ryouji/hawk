import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ConnectionDescriptor } from './ipc-contract';
import { CONFIG_DIR } from './paths';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const valid = (id: string) => /^[a-f0-9]{64}$/.test(id);
const settings = join(CONFIG_DIR, 'remote-cache.json');
const defaults = { enabled: true, limitGB: 20, directory: join(CONFIG_DIR, 'remote-media') };
type Options = typeof defaults;
type Entry = { key: string; name: string; bytes: number; pinned: number; touched: number };
let active: Promise<MediaCache> | undefined;

// 原件按内容寻址，缩略图另分尺寸。目录和文件名不信任远程路径。
function keyFor(target: ConnectionDescriptor, id: string, size = '') {
  return digest(JSON.stringify([target.peer_id, target.credential, id, size]));
}
function leaf(path: string) {
  const name = basename(path.replaceAll('\\', '/'))
    .replace(/[<>:"|?*]/g, '_')
    .replace(/[. ]+$/, '');
  if (
    !name ||
    /^\.hawk$/i.test(name) ||
    /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ||
    Buffer.byteLength(name) > 240 ||
    [...name].some((c) => c.charCodeAt(0) < 32)
  )
    throw new Error('无效文件名');
  return name;
}
export class MediaCache {
  private db: DatabaseSync;
  private epoch = 0;
  constructor(public options: Options) {
    this.db = new DatabaseSync(join(options.directory, 'index.sqlite'));
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS media(key TEXT PRIMARY KEY, name TEXT, bytes INTEGER, touched INTEGER, pinned INTEGER); CREATE INDEX IF NOT EXISTS recency ON media(pinned,touched)',
    );
  }
  close() {
    this.epoch++;
    this.db.close();
  }
  entry(key: string) {
    return this.db.prepare('SELECT * FROM media WHERE key=?').get(key) as Entry | undefined;
  }
  file(row: Entry) {
    if (!valid(row.key) || leaf(row.name) !== row.name) throw new Error('缓存索引无效');
    return join(this.options.directory, row.key, row.name);
  }
  get bytes() {
    return Number(this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS total FROM media').get()!.total);
  }
  get limit() {
    return this.options.limitGB * 1024 ** 3;
  }
  async hit(key: string) {
    if (!this.options.enabled) return null;
    const row = this.entry(key);
    if (!row) return null;
    const file = this.file(row);
    if ((await lstat(join(this.options.directory, key)).catch(() => null))?.isSymbolicLink()) return null;
    const stat = await lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.size !== row.bytes) return null;
    this.db.prepare('UPDATE media SET touched=? WHERE key=?').run(Date.now(), key);
    return file;
  }
  async clean(clear = false) {
    if (clear) this.epoch++;
    let bytes = this.bytes;
    if (!clear && bytes <= this.limit) return;
    const rows = this.db.prepare('SELECT * FROM media WHERE pinned=0 ORDER BY touched').all() as Entry[];
    for (const row of rows) {
      if (!clear && bytes <= this.limit) break;
      if (!this.db.prepare('DELETE FROM media WHERE key=? AND pinned=0 AND touched=?').run(row.key, row.touched).changes) continue;
      await rm(this.file(row), { force: true }).catch(() => {});
      bytes -= row.bytes;
    }
  }
  async store(key: string, path: string, size: number, write: (file: string) => Promise<unknown>, pin = false) {
    const epoch = this.epoch;
    if (!valid(key) || !this.options.enabled || size <= 0 || !Number.isSafeInteger(size) || (!pin && size > this.limit)) return;
    const name = leaf(path);
    const dir = join(this.options.directory, key);
    const tmp = join(dir, randomUUID() + '.part');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if ((await lstat(dir)).isSymbolicLink()) throw new Error('无效缓存目录');
    try {
      await write(tmp);
      if ((await lstat(tmp)).size !== size || epoch !== this.epoch || !this.options.enabled) return;
      const old = this.entry(key);
      const file = old ? this.file(old) : join(dir, name);
      await rename(tmp, file);
      if (epoch !== this.epoch) {
        await rm(file, { force: true });
        return;
      }
      this.db.prepare('INSERT OR REPLACE INTO media VALUES(?,?,?,?,?)').run(key, old?.name ?? name, size, Date.now(), pin || old?.pinned ? 1 : 0);
      await this.clean();
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }
  pin(key: string, value: boolean) {
    this.db.prepare('UPDATE media SET pinned=? WHERE key=?').run(value ? 1 : 0, key);
  }
}
async function open(options: Options) {
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  if ((await lstat(options.directory)).isSymbolicLink()) throw new Error('无效缓存目录');
  return new MediaCache(options);
}
export async function closeMediaCache() {
  const existing = active;
  active = undefined;
  (await existing)?.close();
}
function cache() {
  return (active ??= readFile(settings, 'utf8')
    .then(
      (text) => JSON.parse(text) as Options,
      () => defaults,
    )
    .then(open)
    .catch((error) => {
      active = undefined;
      throw error;
    }));
}
function original(target: ConnectionDescriptor, id: string, path: string) {
  const url = new URL('/api/v1/item/file', target.api_base);
  url.searchParams.set('id', id);
  url.searchParams.set('path', path);
  return url;
}
function remote(target: ConnectionDescriptor, url: URL, method: string, range?: string | null, signal?: AbortSignal) {
  return fetch(url, { method, signal, headers: { Authorization: 'Bearer ' + target.credential, ...(range ? { Range: range } : {}) }, redirect: 'error' });
}
// 完整读取（包括验证缓存所用的 HEAD）不能把部分响应或 204 当成原件。
function fullResponse(response: Response) {
  return response.status === 200 && !response.headers.has('content-range');
}
export async function cachedOriginal(target: ConnectionDescriptor, id: string, path: string) {
  if (!target.remote || !target.peer_id || !valid(id)) return null;
  const file = await (await cache()).hit(keyFor(target, id));
  if (!file) return null;
  const auth = await remote(target, original(target, id, path), 'HEAD', null, AbortSignal.timeout(5000));
  return fullResponse(auth) && Number(auth.headers.get('content-length')) === (await lstat(file)).size ? file : null;
}
export async function rememberOriginal(target: ConnectionDescriptor, id: string, path: string, source: string) {
  if (!target.remote || !target.peer_id || !valid(id)) return;
  const db = await cache();
  const key = keyFor(target, id);
  if (await db.hit(key)) return;
  await db.store(key, path, (await lstat(source)).size, (file) => copyFile(source, file));
}
export async function cacheAction(
  target: ConnectionDescriptor,
  request: { action: string; id?: string; path?: string; limitGB?: number; enabled?: boolean; directory?: string },
) {
  let db = await cache();
  const { action, id, path } = request;
  const key = id ? keyFor(target, id) : '';
  if (action === 'configure') {
    const options = {
      enabled: request.enabled ?? db.options.enabled,
      limitGB: request.limitGB ?? db.options.limitGB,
      directory: request.directory ? join(request.directory, 'hawk-remote-media') : db.options.directory,
    };
    const next = options.directory === db.options.directory ? db : await open(options);
    await mkdir(CONFIG_DIR, { recursive: true });
    await writeFile(settings + '.tmp', JSON.stringify(options));
    await rename(settings + '.tmp', settings);
    if (next !== db) {
      db.close();
      active = Promise.resolve(next);
      db = next;
    }
    db.options = options;
    await db.clean();
  } else if (action === 'clear') await db.clean(true);
  else if (action === 'unpin') {
    db.pin(key, false);
    await db.clean();
  } else if (action === 'pin' && id && path) {
    if (!db.options.enabled) throw new Error('请先开启远程缓存');
    if (await cachedOriginal(target, id, path)) db.pin(key, true);
    else {
      const response = await remote(target, original(target, id, path), 'GET');
      if (!fullResponse(response) || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error('无法获取完整原文件，请确认访问权限');
      }
      await db.store(
        key,
        path,
        Number(response.headers.get('content-length')),
        (file) => pipeline(Readable.fromWeb(response.body!), createWriteStream(file, { flags: 'wx' })),
        true,
      );
      if (!db.entry(key)?.pinned) throw new Error('无法保存原文件');
    }
  }
  return { ...db.options, bytes: db.bytes, pinned: !!db.entry(key)?.pinned };
}

// 仅处理当前连接的素材读取；缓存命中仍以 HEAD 确认位置、内容锁及凭证有效。
export async function mediaResponse(target: ConnectionDescriptor, request: Request): Promise<Response> {
  const source = new URL(request.url);
  const id = source.searchParams.get('id') ?? '';
  const path = source.searchParams.get('path') ?? '';
  const thumb = source.pathname === '/thumbnail';
  if (
    !target.remote ||
    !target.peer_id ||
    source.host !== 'media' ||
    source.searchParams.get('peer') !== target.peer_id ||
    !valid(id) ||
    (!thumb && (source.pathname !== '/file' || !path))
  )
    return new Response(null, { status: 403 });
  const size = thumb ? source.searchParams.get('size') || '1024' : '';
  if (thumb && !['512', '1024'].includes(size)) return new Response(null, { status: 400 });
  const url = original(target, id, path);
  if (thumb) {
    url.pathname = '/api/v1/item/thumbnail';
    url.searchParams.delete('path');
    url.searchParams.set('size', size);
  }
  const key = keyFor(target, id, size);
  const db = await cache().catch(() => null);
  const cors = { 'Access-Control-Allow-Origin': '*' };
  if (request.method === 'POST' && !thumb && request.body) {
    // 仅本机窗口上传成功后传入 File。与远端可见原件的大小一致时才落盘。
    if (source.searchParams.get('proof') !== digest(target.credential + ':media:' + id)) return new Response(null, { status: 403 });
    if (db?.options.enabled && !(await db.hit(key))) {
      const auth = await remote(target, url, 'HEAD', null, request.signal);
      if (fullResponse(auth))
        await db.store(key, path, Number(auth.headers.get('content-length')), (file) =>
          pipeline(Readable.fromWeb(request.body!), createWriteStream(file, { flags: 'wx' })),
        );
    }
    return new Response(null, { status: 204, headers: cors });
  }
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
  const range = request.headers.get('range');
  const file = await db?.hit(key).catch(() => null);
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  const copyHeaders = (res: Response) => {
    for (const h of ['content-type', 'content-length', 'content-range']) if (res.headers.has(h)) headers.set(h, res.headers.get(h)!);
  };
  if (file) {
    const auth = await remote(target, url, 'HEAD', null, request.signal);
    if (!fullResponse(auth)) return new Response(null, { status: auth.ok ? 502 : auth.status, headers });
    const stat = await lstat(file).catch(() => null);
    if (
      stat?.isFile() &&
      stat.size === Number(auth.headers.get('content-length')) &&
      (!thumb || new Date(auth.headers.get('last-modified') ?? 0).getTime() <= stat.mtimeMs)
    ) {
      copyHeaders(auth);
      const length = stat.size;
      let start = 0,
        end = length - 1;
      const match = range?.match(/^bytes=(\d*)-(\d*)$/);
      if (match) {
        start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
        if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
        if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + length } });
        headers.set('content-range', 'bytes ' + start + '-' + end + '/' + length);
        headers.set('content-length', String(end - start + 1));
      }
      return new Response(request.method === 'HEAD' ? null : (Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream<Uint8Array>), {
        headers,
        status: match ? 206 : 200,
      });
    }
  }
  const response = await remote(target, url, request.method, range, request.signal);
  if (!fullResponse(response) && !(range && response.status === 206 && response.headers.has('content-range'))) {
    await response.body?.cancel().catch(() => {});
    return new Response(null, { status: response.ok ? 502 : response.status, headers });
  }
  copyHeaders(response);
  const length = Number(headers.get('content-length'));
  // 只将完整响应写入内容缓存，不把视频中途跳播的片段误作原件。
  if (
    db?.options.enabled &&
    response.body &&
    length > 0 &&
    length <= db.limit &&
    (response.status === 200 || headers.get('content-range') === 'bytes 0-' + (length - 1) + '/' + length)
  ) {
    // 用背压限制写盘速度，避免暂停视频后 tee 在内存里继续堆积整个视频。
    const disk = new PassThrough();
    const storing = db
      .store(key, thumb ? 'thumb.webp' : path, length, (file) => pipeline(disk, createWriteStream(file, { flags: 'wx' })))
      .catch(() => {})
      .finally(() => disk.destroy());
    const source = response.body;
    async function* chunks() {
      try {
        for await (const chunk of source) {
          if (!disk.destroyed) await new Promise<void>((done) => disk.write(chunk, () => done()));
          yield chunk;
        }
        disk.end();
        await storing;
      } finally {
        disk.destroy();
      }
    }
    return new Response(Readable.toWeb(Readable.from(chunks())) as ReadableStream<Uint8Array>, { headers, status: response.status });
  }
  return new Response(response.body, { headers, status: response.status });
}
