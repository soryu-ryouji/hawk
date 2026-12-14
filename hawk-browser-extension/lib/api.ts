// 通过本机 hawk 查询当前库，再直连目标 daemon。
// 请求由扩展后台或弹窗发起。
import type { components } from '../../hawk-app/web/src/shared/api/schema';
import { getSettings } from './settings';
import { discoverLocalBase, resetLocalBase } from './local-discovery';

interface Envelope<T> {
  status: string;
  data: T;
  /** 错误信封时存在：{code, message} */
  error?: { code?: unknown; message?: unknown };
}

export interface LibraryInfo {
  name: string;
  path: string;
}

export interface FolderNode {
  path: string;
  name: string;
  children: FolderNode[];
}

/** 从错误信封提取 code 与 message；无法解析时均为空串 */
function errorInfo(body: unknown): { code: string; message: string } {
  const err = typeof body === 'object' && body !== null ? (body as { error?: unknown }).error : null;
  if (typeof err !== 'object' || err === null) {
    return { code: '', message: '' };
  }
  const { code, message } = err as { code?: unknown; message?: unknown };
  return { code: typeof code === 'string' ? code : '', message: typeof message === 'string' ? message : '' };
}

/** 带 HTTP 状态码与错误码的 API 错误：调用方据此判断是否重登/重试/只读 */
export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 非 2xx 响应转异常：解析错误信封把服务端原因带进消息，否则通知里只有裸状态码 */
async function responseError(res: Response): Promise<Error> {
  let info = { code: '', message: '' };
  try {
    info = errorInfo(await res.json());
  } catch {
    // 响应体不是 JSON（网关错误页等），退回仅状态码
  }
  const detail = [info.code, info.message].filter(Boolean).join('：');
  const message = detail ? `服务端响应 ${res.status}（${detail}）` : `服务端响应 ${res.status}`;
  return new HttpError(res.status, message, info.code || undefined);
}

interface CallOptions {
  method: string;
  token?: string;
  body?: unknown;
}

/** 单次信封请求：不重试，token 由调用方提供 */
async function call<T>(base: string, path: string, opts: CallOptions): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method: opts.method,
    headers: {
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) {
    throw await responseError(res);
  }
  const envelope = (await res.json()) as Envelope<T>;
  if (envelope.status !== 'success') {
    const info = errorInfo(envelope);
    const detail = [info.code, info.message].filter(Boolean).join('：');
    throw new Error(detail ? `服务端返回错误（${detail}）` : '服务端返回错误');
  }
  return envelope.data;
}

/** 自动发现的 Token 缓存（token 每次启动随机生成，服务重启后需重新发现） */
let discovered: { serverUrl: string; token: string; at: number } | null = null;
const DISCOVERY_TTL = 60_000;

async function discoverToken(serverUrl: string): Promise<string> {
  if (discovered && discovered.serverUrl === serverUrl && Date.now() - discovered.at < DISCOVERY_TTL) {
    return discovered.token;
  }
  try {
    const token = await call<string>(serverUrl, '/api/v1/app/admin-token', { method: 'GET' });
    discovered = { serverUrl, token, at: Date.now() };
    return token;
  } catch (e) {
    if (e instanceof Error && e.message.includes('404')) {
      throw new Error('服务端不支持自动获取 Token，请升级 hawk 或在设置中手动填写');
    }
    throw e;
  }
}

/** 当前目标：本机 daemon（local），或本机 hawk app 正在浏览的局域网库（lan）。 */
export interface ResolvedTarget {
  kind: 'local' | 'lan';
  base: string;
  token: string;
  /** 局域网库取目标设备展示名，本地库为空串 */
  label: string;
}

type AppConnection = components['schemas']['AppConnectionDto'];

/**
 * 通过本机发现接口解析当前库。本地库使用集成 token，局域网库使用目标地址与设备 AccessKey 直连。
 */
export async function resolveLocalTarget(): Promise<ResolvedTarget> {
  const s = await getSettings();
  const base = await discoverLocalBase(parsePort(s.localPort));
  let token = s.localToken || (await discoverToken(base));
  const readConnection = () => call<AppConnection>(base, '/api/v1/app/connection', { method: 'GET', token });
  let conn: AppConnection;
  try {
    conn = await readConnection();
  } catch (error) {
    // 纯远程切到本地库时，daemon 接管同一端口，原发现凭证随即失效。
    if (s.localToken || !(error instanceof HttpError) || error.status !== 401) {
      throw error;
    }
    discovered = null;
    token = await discoverToken(base);
    conn = await readConnection();
  }
  if (conn.mode === 'lan') {
    if (!conn.api_base || !conn.credential) {
      throw new Error('本机 hawk 的局域网目标信息不完整，请重新连接该设备');
    }
    return { kind: 'lan', base: conn.api_base, token: conn.credential, label: conn.label || conn.api_base };
  }
  if (conn.mode !== 'local') {
    throw new Error('无法识别本机 hawk 的当前连接');
  }
  return { kind: 'local', base, token, label: '' };
}

/** 高级选项里的端口（留空/非法 → 不用覆盖，走自动发现） */
function parsePort(value: string): number | undefined {
  const port = Number(value.trim());
  return value.trim() !== '' && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const target = await resolveLocalTarget();
  try {
    return await call<T>(target.base, path, { method, token: target.token, body });
  } catch (e) {
    // 自动发现的 token 失效（app 重启）→ 重新解析重试一次
    if (e instanceof HttpError && e.status === 401) {
      discovered = null;
      resetLocalBase(); // app 重启可能换了端口，重试时重新探活
      const retry = await resolveLocalTarget();
      return call<T>(retry.base, path, { method, token: retry.token, body });
    }
    if (target.kind === 'lan') {
      // 局域网目标：把「连不上」与「目标只读」说清楚，而不是抛裸 fetch 错误 / 403
      if (e instanceof HttpError && e.status === 403 && e.code === 'READ_ONLY') {
        throw new Error(`「${target.label}」只读：在目标设备 hawk 的局域网设备列表里改为可读写后重试`);
      }
      if (!(e instanceof HttpError)) {
        throw new Error(`无法连接局域网库「${target.label}」：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    throw e;
  }
}

/** 连接检查：返回素材库信息 */
export function fetchLibraryInfo() {
  return request<LibraryInfo>('GET', '/api/v1/library/info');
}

/** 文件夹树（拖拽保存面板用） */
export function fetchFolderList() {
  return request<FolderNode>('GET', '/api/v1/folder/list');
}

/** 新建文件夹（parent_path 传 null 表示根目录） */
export function createFolder(name: string) {
  return request('POST', '/api/v1/folder/create', { name, parent_path: null });
}

// 收集来源网页对应 hawk 的 Item.url 字段（与 Eagle 的 website 参数同义）：
// 图片内容由扩展下载后以 base64 提交，website 即素材的「来源网址」，入库时记录到 Item.url。

/** 按 base64 导入（浏览器下载后的图片内容）；website 为来源网页。
 *  不传 name：服务端以内容哈希命名，同一张图永远同名同路径（重复收藏只会刷新时间）。 */
export function addItemByBase64(imgBase64: string, website?: string, folderPath?: string) {
  return request(
    'POST',
    '/api/v1/item/add',
    {
      img_base64: imgBase64,
      ...(website ? { website } : {}),
      ...(folderPath ? { folder_path: folderPath } : {}),
    },
  );
}
