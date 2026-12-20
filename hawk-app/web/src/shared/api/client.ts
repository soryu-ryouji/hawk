// API 连接配置与请求封装：baseURL、Bearer 头、信封解包、ApiError。
// Electron 从主进程取得连接参数。局域网 Web 始终使用同源 Session Cookie。

import { shallowReactive } from 'vue';
import { hasShell } from '@/shared/lib/platform';

interface ApiConfig {
  api: string;
  credential: string;
}

let config: ApiConfig | null = null;

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public httpStatus: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function initApi(): ApiConfig | null {
  if (!hasShell) {
    config = { api: location.origin, credential: '' };
    return config;
  }
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const api = hash.get('api');
  config = api ? { api, credential: hash.get('token') || '' } : null;
  return config;
}

// ---- 文件夹/分类/标签锁的解锁票据（内存态；daemon 重启即失效，重新输密码即可） ----
// 票据由各客户端独立持有：分享页面链接不带票据，解锁状态不扩散

/** 已解锁的锁条目：key = `${dimension}:${name}`（name 为锁条目名，文件夹是覆盖该路径的最近锁定祖先） */
const unlockTickets = shallowReactive(new Map<string, string>());
/** 关窗、切库后，之前发出的解锁请求不能把票据带进新会话。 */
export let unlockGeneration = 0;

export function lockKey(dimension: 'folder' | 'category' | 'tag', name: string): string {
  return `${dimension}:${name}`;
}

export function hasUnlockTicket(dimension: 'folder' | 'category' | 'tag', name: string): boolean {
  return unlockTickets.has(lockKey(dimension, name));
}

/** 解锁成功后登记票据：后续请求自动附带（header + img/SSE 查询参数） */
export function addUnlockTicket(dimension: 'folder' | 'category' | 'tag', name: string, ticket: string): void {
  unlockTickets.set(lockKey(dimension, name), ticket);
}

/** 丢弃票据即「锁定回去」（仅影响本客户端；票据仍留在 daemon 内存，但无持有者） */
export function dropUnlockTicket(dimension: 'folder' | 'category' | 'tag', name: string): void {
  unlockTickets.delete(lockKey(dimension, name));
}

/** 即使尚无票据也作废在途验证。返回是否曾有解锁内容。 */
export function clearUnlockTickets(): boolean {
  unlockGeneration++;
  const hadTickets = unlockTickets.size > 0;
  unlockTickets.clear();
  return hadTickets;
}

/** 全部票据的请求头值（逗号拼接；无票据返回 null） */
export function unlockHeaderValue(): string | null {
  return unlockTickets.size > 0 ? [...unlockTickets.values()].join(',') : null;
}

/** 全部票据的查询参数值（<img> 直链与 SSE 用；无票据返回 null） */
export function unlockQueryValue(): string | null {
  return unlockTickets.size > 0 ? [...unlockTickets.values()].join(',') : null;
}

/** server 重启后整体更换连接（主进程经 hawk:server-started 推送新地址/token）；
 *  票据是 daemon 内存态，重启即失效 → 同步清空 */
export function configureApi(next: { api: string; credential: string }): void {
  config = { ...next };
  clearUnlockTickets();
}

export function apiConfig(): ApiConfig {
  if (!config) {
    throw new ApiError('NO_CONFIG', '缺少后端连接配置', 0);
  }
  return config;
}

/** 统一请求：信封解包，status==='error' 或 HTTP 非 2xx 时抛 ApiError */
export async function request<T>(method: string, path: string, opts?: { body?: unknown; query?: Record<string, string> }): Promise<T> {
  const { api, credential } = apiConfig();
  const url = new URL(api + path);
  for (const [key, value] of Object.entries(opts?.query ?? {})) {
    url.searchParams.set(key, value);
  }

  // FormData（multipart 上传）不做 JSON 序列化，让 fetch 自带 boundary 的 Content-Type
  const raw = opts?.body instanceof FormData ? opts.body : undefined;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
        // 浏览器（局域网 Web）Cookie 写请求的 CSRF 校验标记；Electron 本地环回不需要。
        ...(!hasShell ? { 'X-Hawk-Client': 'web' } : {}),
        ...(unlockHeaderValue() ? { 'X-Hawk-Unlock': unlockHeaderValue()! } : {}),
        ...(opts?.body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
      },
      body: raw ?? (opts?.body !== undefined ? JSON.stringify(opts.body) : undefined),
    });
  } catch {
    throw new ApiError('NETWORK', '无法连接 hawk-daemon', 0);
  }

  const envelope = (await res.json().catch(() => null)) as {
    status: string;
    data?: T;
    error?: { code: string; message: string };
  } | null;

  if (!res.ok || !envelope || envelope.status === 'error') {
    throw new ApiError(envelope?.error?.code ?? 'INTERNAL', envelope?.error?.message ?? `HTTP ${res.status}`, res.status);
  }
  return envelope.data as T;
}
