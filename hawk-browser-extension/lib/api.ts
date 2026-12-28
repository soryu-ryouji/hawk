// 插件只访问本机桌面端集成服务。短期凭证只保留在当前操作的后台上下文。
import type { components } from '../../hawk-app/web/src/shared/api/schema';

type Schema = components['schemas'];
export type FolderNode = Schema['FolderNode'];
export type Target = Schema['IntegrationStatus'] & { base: string };

let lastPort: number | undefined;
export class TargetUnavailableError extends Error {}

async function probe(port: number): Promise<Target | null> {
  const base = `http://127.0.0.1:${port}/integration/v1`;
  const res = await fetch(base + '/status', { redirect: 'error', signal: AbortSignal.timeout(800) }).catch(() => null);
  if (!res) return null;
  const result = await res.json().catch(() => null) as (Schema['IntegrationStatusResponse'] & {error?: {message?: string}}) | null;
  if (res.status === 503 && result?.error?.message) throw new TargetUnavailableError(result.error.message);
  const data = result?.data;
  if (!res.ok || result?.status !== 'success' || !data?.target_id || !data.token || typeof data.label !== 'string') return null;
  lastPort = port;
  return { base, target_id: data.target_id, token: data.token, label: data.label };
}

export async function currentTarget(expected?: string): Promise<Target> {
  let target = lastPort ? await probe(lastPort) : null;
  for (let port = 27401; !target && port <= 27410; port++) {
    // 桌面端原端口重启时，缓存连接可能刚好失效。重新探测也要覆盖该端口。
    target = await probe(port);
  }
  if (!target) throw new TargetUnavailableError('未找到本机 hawk，请确认新版桌面端已启动');
  if (expected && expected !== target.target_id) throw new Error('素材库已切换，请重新选择保存位置');
  return target;
}

async function request(target: Target, path: '/folders' | '/items', body?: FormData | Schema['IntegrationFolder']) {
  const res = await fetch(target.base + path, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + target.token,
      'X-Hawk-Target': target.target_id,
      ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body instanceof FormData ? body : JSON.stringify(body),
  });
  const result = await res.json().catch(() => null) as { status: string; data?: FolderNode; error?: {message?: string} } | null;
  if (!res.ok || result?.status !== 'success') {
    throw new Error(result?.error?.message || `hawk 请求失败（HTTP ${res.status}）`);
  }
  return result.data;
}

export async function fetchFolderList(target: Target): Promise<FolderNode> {
  const tree = await request(target, '/folders');
  if (!tree) throw new Error('素材库未返回目录');
  return tree;
}

export function createFolder(target: Target, name: string) {
  return request(target, '/folders', { name });
}

export function uploadItem(target: Target, { file, website, folder_path }: Schema['IntegrationItem']) {
  const form = new FormData();
  form.append('file', file);
  if (website) form.append('website', website);
  if (folder_path) form.append('folder_path', folder_path);
  return request(target, '/items', form);
}
