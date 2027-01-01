// API 连接配置与请求封装：baseURL、Bearer 头、信封解包、ApiError。
// Electron 从主进程取得连接参数。局域网 Web 始终使用同源 Session Cookie。

import { shallowRef } from 'vue';
import { hasShell, shell } from '@/shared/lib/platform';
import { cacheableMetadata, clearMetadataCache, digest, metadataEntry, setLockFree, setMetadataEnabled, switchMetadataScope } from './metadata-cache';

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

// ---- 全局内容锁的解锁票据（内存态；daemon 重启即失效，重新输密码即可） ----
// 票据由各客户端独立持有：分享页面链接不带票据，解锁状态不扩散

const unlockTicket = shallowRef<string | null>(null);
/** 关窗、切库后，之前发出的解锁请求不能把票据带进新会话。 */
export let unlockGeneration = 0;

export function hasUnlockTicket(): boolean {
  return unlockTicket.value !== null;
}

/** 解锁成功后登记票据：后续请求自动附带（header + img/SSE 查询参数） */
export function setUnlockTicket(ticket: string): void {
  unlockGeneration++;
  unlockTicket.value = ticket;
}

/** 即使尚无票据也作废在途验证。返回是否曾有解锁内容。 */
export function clearUnlockTicket(): boolean {
  unlockGeneration++;
  const hadTicket = unlockTicket.value !== null;
  unlockTicket.value = null;
  return hadTicket;
}

/** 全局票据的请求头值（无票据返回 null） */
export function unlockHeaderValue(): string | null {
  return unlockTicket.value;
}

/** 全局票据的查询参数值（<img> 直链与 SSE 用；无票据返回 null） */
export function unlockQueryValue(): string | null {
  return unlockTicket.value;
}

/** server 重启后整体更换连接（主进程经 hawk:server-started 推送新地址/token）；
 *  票据是 daemon 内存态，重启即失效 → 同步清空 */
export function configureApi(next: ApiConfig | null): void {
  switchMetadataScope('');
  config = next && { ...next };
  clearUnlockTicket();
}

export function apiConfig(): ApiConfig {
  if (!config) {
    throw new ApiError('NO_CONFIG', '缺少后端连接配置', 0);
  }
  return config;
}

/** 统一请求：信封解包，status==='error' 或 HTTP 非 2xx 时抛 ApiError */
export async function request<T>(method: string, path: string, opts?: { body?: unknown; query?: Record<string, string>; signal?: AbortSignal }): Promise<T> {
  const signal = opts?.signal;
  signal?.throwIfAborted();
  const current = apiConfig();
  const { api, credential } = current;
  const generation = unlockGeneration;
  const url = new URL(api + path);
  for (const [key, value] of Object.entries(opts?.query ?? {})) {
    url.searchParams.set(key, value);
  }

  // FormData（multipart 上传）不做 JSON 序列化，让 fetch 自带 boundary 的 Content-Type
  const raw = opts?.body instanceof FormData ? opts.body : undefined;
  const readable = cacheableMetadata(method, path);
  const entry = hasShell && !hasUnlockTicket() && readable ? await metadataEntry(JSON.stringify([url.pathname, url.search, opts?.body])) : undefined;
  signal?.throwIfAborted();
  if (generation !== unlockGeneration || current !== config) throw new DOMException('连接已切换', 'AbortError');
  if (entry && 'data' in entry) return entry.data as T;
  let res: Response | undefined;
  let envelope: { status: string; data?: T; error?: { code: string; message: string } } | null = null;
  try {
    res = await fetch(url, {
      method,
      signal,
      headers: {
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
        // 浏览器（局域网 Web）Cookie 写请求的 CSRF 校验标记；Electron 本地环回不需要。
        ...(!hasShell ? { 'X-Hawk-Client': 'web' } : {}),
        ...(unlockHeaderValue() ? { 'X-Hawk-Unlock': unlockHeaderValue()! } : {}),
        ...(opts?.body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
      },
      body: raw ?? (opts?.body !== undefined ? JSON.stringify(opts.body) : undefined),
    });
    envelope = await res.json();
  } catch (error) {
    // 响应头到达后读取正文也可能被取消，保留调用方的取消原因。
    signal?.throwIfAborted();
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    if (!res) throw new ApiError('NETWORK', '无法连接 hawk-daemon', 0);
  }
  signal?.throwIfAborted();
  if (current !== config) throw new DOMException('连接已切换', 'AbortError');
  if (!res.ok || !envelope || envelope.status === 'error') {
    if (res.status === 401 || res.status === 403) setLockFree(false);
    throw new ApiError(envelope?.error?.code ?? 'INTERNAL', envelope?.error?.message ?? `HTTP ${res.status}`, res.status);
  }
  if (hasShell && current === config && generation === unlockGeneration) {
    if (path === '/api/v1/app/info' && (envelope.data as { channel?: string })?.channel === 'lan_peer') {
      switchMetadataScope('');
      try {
        const [conn, status] = await Promise.all([shell.getConnection(), shell.remoteCache({ action: 'status' })]);
        if (conn?.kind === 'lan' && conn.peer_id && conn.api_base === api && conn.credential === credential) {
          const scope = await digest(JSON.stringify([conn.peer_id, credential]));
          if (config === current && generation === unlockGeneration) {
            switchMetadataScope(scope);
            setMetadataEnabled(status.enabled);
          }
        }
      } catch {
        /* 本地缓存不可用不影响连接 */
      }
    } else if (path === '/api/v1/lock/list') {
      const locks = envelope.data as { folders: string[]; categories: string[]; tags: string[]; unlocked: boolean };
      setLockFree(!locks?.unlocked && locks?.folders?.length === 0 && locks.categories?.length === 0 && locks.tags?.length === 0);
    } else if (!readable && method !== 'GET') void clearMetadataCache();
    else entry?.save?.(envelope.data);
  }
  if (current !== config) throw new DOMException('连接已切换', 'AbortError');
  return envelope.data as T;
}
