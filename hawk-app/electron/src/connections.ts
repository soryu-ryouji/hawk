// 连接编排：本地库 + 局域网直连（纯 HTTP）。
// 桌面端与插件共享同一个当前目标，局域网请求直达目标 daemon。
import os from 'node:os';
import type { components } from '../../web/src/shared/api/schema';
import { discoverLanPeers, lanAddresses } from './lan';
import { getStartedConn } from './server';
import { getMainWindow } from './window';
import { setResourceAuth } from './resource-auth';
import {
  getLibraryRoot,
  libraryDisplayName,
  getLanTarget,
  getStoredLanPeer,
  listLanPeers,
  removeStoredLanPeer,
  setLanTarget,
  upsertLanPeer,
} from './app-config';
import {
  IPC,
  type ConnectionDescriptor,
  type ConnectionNotice,
  type ConnectionState,
  type LanAccessKey,
  type LanKeyRequest,
  type PutLanBody,
  type LanClient,
  type LanPairRequest,
  type LanPeer,
  type LanPeerProfile,
  type LanSettings,
} from './ipc-contract';

let lanConn: ConnectionDescriptor | null = null;
let restoring = false;
let lanGeneration = 0;

function beginLanChange(restore = false) {
  restoring = restore;
  return ++lanGeneration;
}
/** 局域网断开后保持目标并每 10s 探测；只有用户显式切本地/忘记设备才清 target。 */
let lanReconnecting = false;
const LAN_MONITOR_INTERVAL_MS = 10_000;

function localDescriptor(): ConnectionDescriptor | null {
  const conn = getStartedConn();
  return conn ? { api_base: conn.address, credential: conn.admin_token, label: '我的库', remote: false, kind: 'local' } : null;
}

/** 当前活动连接描述符：局域网直连优先，其次本地库。 */
export function currentDescriptor(): ConnectionDescriptor | null {
  return lanConn ?? (restoring ? null : localDescriptor());
}

// 本机提供给其他设备查询的索引始终绑定本机 daemon，独立于当前窗口正在浏览的设备。
export function localTarget() {
  const descriptor = localDescriptor();
  const id = getLibraryRoot();
  return descriptor && id ? { ...descriptor, id } : null;
}

// 浏览器采集、MCP 与扩展命令只跟随当前就绪的库。断线等待时不能回落本地库。
export function integrationTarget() {
  const conn = currentDescriptor();
  if (!conn || lanReconnecting || restoring) return null;
  const id = conn.kind === 'lan' ? conn.peer_id : getLibraryRoot();
  if (!id) return null;
  return { ...conn, id, label: conn.kind === 'local' ? libraryDisplayName(id) : conn.label };
}

/** 局域网连接健康状态：页面晚于事件加载时用它恢复恢复等待界面。 */
export function connectionState(): ConnectionState {
  return { reconnecting: lanReconnecting, label: lanConn?.label ?? null };
}

function emitConnectionNotice(channel: string): void {
  if (!lanConn) {
    return;
  }
  const notice: ConnectionNotice = { label: lanConn.label, peer_id: lanConn.peer_id };
  getMainWindow()?.webContents.send(channel, notice);
}

function emitConnection(descriptor: ConnectionDescriptor): void {
  setResourceAuth(descriptor.api_base, descriptor.credential);
  getMainWindow()?.webContents.send(IPC.connectionChanged, descriptor);
}

function checkLanChange(generation: number): void {
  if (generation !== lanGeneration) throw new Error('局域网连接已取消');
}

function switchToLocal(): void {
  beginLanChange();
  if (lanConn === null) {
    return;
  }
  lanConn = null;
  stopLanMonitor();
  const local = localDescriptor();
  if (local) emitConnection(local);
  else {
    setResourceAuth();
    getMainWindow()?.webContents.send(IPC.connectionChanged, null);
  }
}

/** 用户显式打开本地库（换库/选库）：丢掉内存中的局域网连接与上次目标。
 *  不发 connection-changed——当前 daemon 马上要被换掉，就绪后 serverStarted 会带新连接。 */
export function forgetLanConnection(): void {
  setLanTarget(null);
  beginLanChange();
  if (lanConn) setResourceAuth();
  lanConn = null;
  stopLanMonitor();
}

// ---------- daemon REST（本地环回，admin token） ----------

async function daemonCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  const conn = getStartedConn();
  if (!conn) {
    throw new Error('本地服务未就绪');
  }
  const res = await fetch(`${conn.address}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${conn.admin_token}`,
      'Content-Type': 'application/json',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const envelope = (await res.json().catch(() => null)) as {
    status: string;
    data?: T;
    error?: { message?: string };
  } | null;
  if (!res.ok || !envelope || envelope.status === 'error') {
    throw new Error(envelope?.error?.message ?? `HTTP ${res.status}`);
  }
  return envelope.data as T;
}

async function directCall<T>(base: string, path: string, token: string, method = 'GET', body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    throw new Error('无法连接局域网设备（确认在同一网络且目标已启用局域网访问）');
  }
  const envelope = (await res.json().catch(() => null)) as {
    status: string;
    data?: T;
    error?: { message?: string };
  } | null;
  if (!res.ok || !envelope || envelope.status === 'error') {
    throw new Error(envelope?.error?.message ?? `HTTP ${res.status}`);
  }
  return envelope.data as T;
}

interface TargetAppInfo {
  has_library: boolean;
}

/** 手动连接地址省略端口时使用的 peer 端口，与 daemon 的默认 peer_port 一致。 */
export const DEFAULT_LAN_PEER_PORT = 27375;

/** URL 解析会把 :80 归一为空端口，这里直接看原始 authority 是否写了端口。 */
function hasExplicitPort(candidate: string): boolean {
  const authority = candidate.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/, 1)[0] ?? '';
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  return hostPort.startsWith('[') ? /^\[[^\]]+\]:\d+$/.test(hostPort) : /:\d+$/.test(hostPort);
}

/** 规范化手动输入的局域网地址：补 http、去掉尾部斜杠；http 未写端口时补默认 peer 端口。 */
export function normalizeLanURL(url: string): string {
  const candidate = /^https?:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`;
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('局域网设备地址必须使用 http/https');
  }
  if (parsed.protocol === 'http:' && !hasExplicitPort(candidate)) {
    parsed.port = String(DEFAULT_LAN_PEER_PORT);
  }
  return parsed.toString().replace(/\/+$/, '');
}

// ---------- 局域网管理面 ----------

export async function lanGetSettings(): Promise<LanSettings> {
  return daemonCall<LanSettings>('GET', '/api/v1/app/lan');
}

export function lanSaveSettings(body: PutLanBody): Promise<LanSettings> {
  return daemonCall<LanSettings>('PUT', '/api/v1/app/lan', body);
}

const deviceKeysPath = '/api/v1/app/lan/device-keys';

export function lanCreateKey(body: LanKeyRequest): Promise<LanAccessKey> {
  return daemonCall<LanAccessKey>('POST', deviceKeysPath, body);
}

export function lanGetKey(id: string): Promise<LanAccessKey> {
  return daemonCall<LanAccessKey>('GET', deviceKeysPath + '/' + encodeURIComponent(id));
}

export async function lanDeleteKey(id: string): Promise<void> {
  await daemonCall('DELETE', deviceKeysPath + '/' + encodeURIComponent(id));
}

export async function lanDiscover(): Promise<{ peers: LanPeer[] }> {
  // 无本地库时不会启动 daemon；发现与直连都必须仍然可用。
  if (!getStartedConn()) {
    return { peers: await discoverLanPeers() };
  }
  return daemonCall<{ peers: LanPeer[] }>('GET', '/api/v1/app/lan/peers');
}

export async function lanPeers(): Promise<{ peers: LanPeerProfile[] }> {
  return { peers: listLanPeers() };
}

export async function lanSpeedTest(): Promise<{ latency_ms: number }> {
  const peerId = lanConn?.peer_id;
  if (!peerId) {
    throw new Error('当前未连接局域网设备');
  }
  const profile = getStoredLanPeer(peerId);
  if (!profile) {
    throw new Error('局域网设备记录不存在，请重新配对');
  }
  await directCall<TargetAppInfo>(profile.url, '/api/v1/app/info', profile.peer_key);
  const samples: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const started = Date.now();
    await directCall<TargetAppInfo>(profile.url, '/api/v1/app/info', profile.peer_key);
    samples.push(Date.now() - started);
  }
  samples.sort((a, b) => a - b);
  return { latency_ms: samples[Math.floor(samples.length / 2)] };
}

type ReversePeerProfile = components['schemas']['LanReversePeerDto'];
type LanPairedPeer = components['schemas']['LanPairedPeerDto'];

async function addReversePeerKey(target: LanPeer, check: () => void): Promise<{ keyId: string; profile: ReversePeerProfile } | null> {
  const owner = getStartedConn();
  if (!owner || !(await lanGetSettings()).peer_enabled) return null;
  check();
  const key = await lanCreateKey({
    label: target.name,
    peer_id: target.id,
    library_name: target.library_name,
    url: target.url,
  });
  try {
    check();
    const settings = await lanGetSettings();
    check();
    return {
      keyId: key.id,
      profile: {
        peer_id: settings.peer_id,
        name: settings.name,
        library_name: settings.library_name,
        urls: settings.peer_active_port ? lanAddresses().map((ip) => 'http://' + ip + ':' + settings.peer_active_port) : [],
        peer_key: key.access_key,
        target_library_id: settings.target_library_id,
      },
    };
  } catch (error) {
    if (getStartedConn() === owner) await lanDeleteKey(key.id).catch(() => {});
    throw error;
  }
}

export async function lanPairRequests(): Promise<{ requests: LanPairRequest[] }> {
  return daemonCall<{ requests: LanPairRequest[] }>('GET', '/api/v1/app/lan/pair-requests');
}

export async function lanClients(): Promise<{ clients: LanClient[] }> {
  return daemonCall<{ clients: LanClient[] }>('GET', '/api/v1/app/lan/clients');
}

export async function lanDecidePairRequest(requestId: string, body: { allow: boolean }): Promise<{ status: string }> {
  const result = await daemonCall<{ status: string; peer?: LanPairedPeer }>(
    'POST',
    '/api/v1/app/lan/pair-requests/' + encodeURIComponent(requestId) + '/decision',
    body,
  );
  if (result.status === 'approved' && result.peer) {
    upsertLanPeer({
      id: result.peer.id,
      name: result.peer.name,
      library_name: result.peer.library_name,
      url: normalizeLanURL(result.peer.url),
      peer_key: result.peer.peer_key,
      last_connected_at_ms: 0,
    });
  }
  return { status: result.status };
}

export async function lanForget(peerId: string): Promise<void> {
  const active = lanConn?.peer_id === peerId || getLanTarget() === peerId;
  removeStoredLanPeer(peerId);
  if (active) switchToLocal();
}

export async function lanPair(input: { peer: LanPeer }): Promise<ConnectionDescriptor> {
  const generation = beginLanChange();
  const base = normalizeLanURL(input.peer.url);
  const owner = getStartedConn();
  const check = () => {
    checkLanChange(generation);
    if (getStartedConn() !== owner) throw new Error('局域网连接已取消');
  };

  // 同一目标换网段后重新点击“配对”时，先用已保存的 AccessKey 探测新地址：
  // 目标仍认可该 key 就直接更新 URL 连接，不再生成新 key、不再让目标端重复确认。
  const existing = getStoredLanPeer(input.peer.id);
  if (existing) {
    const info = await directCall<TargetAppInfo>(base, '/api/v1/app/info', existing.peer_key).catch(() => null);
    check();
    if (info?.has_library) {
      return connectLanPeer({ ...existing, name: input.peer.name, library_name: input.peer.library_name, url: base, last_connected_at_ms: Date.now() });
    }
  }

  check();
  // 有本地库时附带反向连接信息，让目标也能回连；无本地库走协议原生支持的单向配对。
  const reverse = owner ? await addReversePeerKey(input.peer, check) : null;
  let approved = false;
  try {
    check();
    const created = await directCall<{ request_id: string; expires_in_seconds: number }>(base, '/api/v1/app/lan/pair-requests', '', 'POST', {
      client_name: os.hostname(),
      ...(reverse ? { reverse: reverse.profile } : {}),
    });
    check();
    const requestId = created.request_id;
    const deadline = Date.now() + Math.min(Math.max(created.expires_in_seconds, 1), 95) * 1000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      check();
      const status = await directCall<{
        protocol: number;
        status: 'pending' | 'approved' | 'denied' | 'expired';
        access_key?: string;
        peer_id?: string;
        name?: string;
        library_name?: string;
        target_library_id?: string;
      }>(base, '/api/v1/app/lan/pair-requests/' + encodeURIComponent(requestId), '', 'GET');
      check();
      if (status.protocol !== 3) {
        throw new Error('目标端配对协议版本不兼容，请将两端 hawk 升级到同一版本');
      }
      if (status.status === 'denied') {
        throw new Error('对方拒绝了配对请求');
      }
      if (status.status === 'expired') {
        throw new Error('配对请求已过期，请重新发起');
      }
      if (status.status !== 'approved') {
        continue;
      }
      if (!status.access_key) {
        throw new Error('目标设备返回了无效的访问凭证');
      }
      const info = await directCall<TargetAppInfo>(base, '/api/v1/app/info', status.access_key);
      if (!info.has_library) {
        throw new Error('目标设备未打开素材库');
      }
      check();
      const peerId = status.peer_id || input.peer.id;
      const connected = connectLanPeer({
        id: peerId,
        name: status.name || input.peer.name,
        library_name: status.library_name || input.peer.library_name,
        url: base,
        peer_key: status.access_key,
        last_connected_at_ms: Date.now(),
      });
      approved = true;
      return connected;
    }
    throw new Error('等待对方确认超时，请重新发起配对');
  } finally {
    // 切库后即便本地地址没变，也不能用新 daemon 的凭证撤销旧库的密钥。
    if (!approved && reverse && getStartedConn() === owner) {
      await lanDeleteKey(reverse.keyId).catch(() => {});
    }
  }
}

type StoredProfile = NonNullable<ReturnType<typeof getStoredLanPeer>>;

/** 验证保存地址；失效时发现同一 peer id 的新地址并再次验证，绝不把离线目标当连接成功。 */
async function resolveLanProfile(profile: StoredProfile): Promise<StoredProfile> {
  let lastError: unknown;
  try {
    const info = await directCall<TargetAppInfo>(profile.url, '/api/v1/app/info', profile.peer_key);
    if (!info.has_library) {
      throw new Error('目标设备未打开素材库');
    }
    return profile;
  } catch (error) {
    lastError = error;
  }

  const peers = await lanDiscover()
    .then((result) => result.peers)
    .catch(() => []);
  for (const peer of peers) {
    if (peer.id !== profile.id) {
      continue;
    }
    const base = normalizeLanURL(peer.url);
    try {
      const info = await directCall<TargetAppInfo>(base, '/api/v1/app/info', profile.peer_key);
      if (!info.has_library) {
        throw new Error('目标设备未打开素材库');
      }
      return { ...profile, name: peer.name, library_name: peer.library_name, url: base };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('无法连接局域网设备（确认在同一网络且目标已启用局域网访问）');
}

export async function lanConnect(peerId: string): Promise<ConnectionDescriptor> {
  const generation = beginLanChange();
  return connectSavedPeer(peerId, () => generation === lanGeneration);
}

async function connectSavedPeer(peerId: string, isCurrent: () => boolean): Promise<ConnectionDescriptor> {
  const profile = getStoredLanPeer(peerId);
  if (!profile) {
    throw new Error('局域网设备记录不存在，请重新配对');
  }
  const resolved = await resolveLanProfile(profile);
  if (!isCurrent() || getStoredLanPeer(peerId)?.peer_key !== profile.peer_key) throw new Error('局域网连接已取消');
  return connectLanPeer({ ...resolved, last_connected_at_ms: Date.now() });
}

interface TargetLanConnectionInfo {
  protocol: number;
  peer_id: string;
  name: string;
  library_name: string;
  peer_port: number;
  target_library_id: string;
}

export async function lanConnectWithKey(input: { url: string; accessKey: string }): Promise<ConnectionDescriptor> {
  const generation = beginLanChange();
  const base = normalizeLanURL(input.url);
  const accessKey = input.accessKey.trim();
  if (!accessKey) {
    throw new Error('访问密钥不能为空');
  }
  const info = await directCall<TargetLanConnectionInfo>(base, '/api/v1/app/lan/connection-info', '');
  checkLanChange(generation);
  if (info.protocol !== 3) {
    throw new Error('目标端配对协议版本不兼容，请将两端 hawk 升级到同一版本');
  }
  const appInfo = await directCall<TargetAppInfo>(base, '/api/v1/app/info', accessKey);
  if (!appInfo.has_library) {
    throw new Error('目标设备未打开素材库');
  }
  checkLanChange(generation);
  return connectLanPeer({
    id: info.peer_id,
    name: info.name,
    library_name: info.library_name,
    url: base,
    peer_key: accessKey,
    last_connected_at_ms: Date.now(),
  });
}

function connectLanPeer(profile: StoredProfile): ConnectionDescriptor {
  // 目标与设备记录一次写入，提交成功后再更新内存、鉴权和 IPC。
  upsertLanPeer(profile, true);
  lanConn = {
    api_base: profile.url,
    credential: profile.peer_key,
    label: `${profile.name}（${profile.library_name}）`,
    remote: true,
    kind: 'lan',
    peer_id: profile.id,
  };
  startLanMonitor(profile.id);
  emitConnection(lanConn);
  return lanConn;
}

// ---------- 局域网连接健康检查 ----------

let lanMonitorTimer: ReturnType<typeof setInterval> | null = null;
let pendingCheck: ConnectionDescriptor | null = null;

function stopLanMonitor(): void {
  if (lanMonitorTimer) {
    clearInterval(lanMonitorTimer);
    lanMonitorTimer = null;
  }
  pendingCheck = null;
  lanReconnecting = false;
}

async function checkLan(peerId: string): Promise<void> {
  // 同一 peer 可以使用另一地址或密钥重连，必须比对本次连接对象。
  const current = lanConn;
  if (!current || current.peer_id !== peerId || pendingCheck === current) return;
  pendingCheck = current;
  try {
    const profile = getStoredLanPeer(peerId);
    if (!profile) {
      throw new Error('局域网设备记录不存在');
    }
    const resolved = await resolveLanProfile(profile);
    if (lanConn !== current || getStoredLanPeer(peerId)?.peer_key !== profile.peer_key) return;
    upsertLanPeer({ ...resolved, last_connected_at_ms: Date.now() });
    const label = `${resolved.name}（${resolved.library_name}）`;
    if (current.api_base !== resolved.url || current.label !== label) {
      // 设备换 IP 后前端必须拿到新 base；不能只在主进程配置里悄悄更新。
      lanConn = { ...current, api_base: resolved.url, label };
      lanReconnecting = false;
      emitConnection(lanConn);
    } else if (lanReconnecting) {
      lanReconnecting = false;
      emitConnectionNotice(IPC.connectionRestored);
    }
  } catch {
    if (lanConn !== current) return;
    if (!lanReconnecting) {
      lanReconnecting = true;
      emitConnectionNotice(IPC.connectionLost);
    }
  } finally {
    if (pendingCheck === current) pendingCheck = null;
  }
}

function startLanMonitor(peerId: string): void {
  stopLanMonitor();
  // 固定每 10s 验证并在需要时重新发现；断线后保留目标直到成功或用户显式切回本地。
  lanMonitorTimer = setInterval(() => {
    void checkLan(peerId);
  }, LAN_MONITOR_INTERVAL_MS);
}

export async function restoreLanSession(isCurrent: () => boolean = () => true): Promise<ConnectionDescriptor | null> {
  const target = getLanTarget();
  if (!target || !getStoredLanPeer(target)) {
    return null;
  }
  const generation = beginLanChange(true);
  try {
    return await connectSavedPeer(target, () => generation === lanGeneration && getLanTarget() === target && isCurrent());
  } catch {
    // 保留 lanTarget 与历史记录；无本地库时留在设备选择页，下次启动仍会重试。
    return null;
  } finally {
    if (generation === lanGeneration) restoring = false;
  }
}

/** 断开当前局域网连接并回切本地库（幂等）。 */
export async function disconnectCurrent(): Promise<ConnectionDescriptor | null> {
  setLanTarget(null);
  switchToLocal();
  return currentDescriptor();
}
