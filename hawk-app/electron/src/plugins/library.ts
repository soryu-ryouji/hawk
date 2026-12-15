import { createHash } from 'node:crypto';
import type { components } from '../../../web/src/shared/api/schema';
import type { integrationTarget } from '../connections';
type Schema = components['schemas'];
export type Target = NonNullable<ReturnType<typeof integrationTarget>>;
export type Current = () => Target | null;
export const scope = (target: Target) => createHash('sha256').update(target.id).digest('hex');

export function active(current: Current): Target {
  const target = current();
  if (!target) throw new Error('素材库未连接或正在重连');
  return target;
}

export function local(current: Current): Target {
  const target = current();
  if (!target || target.kind !== 'local' || target.remote) throw new Error('请先打开本地素材库');
  return target;
}

// 固定一次调用的目标与凭证。重连或切库时拒绝跨目标继续操作。
export class LibraryAccess {
  constructor(
    readonly target: Target,
    private current: Current,
    private signal: AbortSignal,
  ) {}
  check() {
    const now = this.current();
    if (
      this.signal.aborted ||
      !now ||
      now.kind !== this.target.kind ||
      now.id !== this.target.id ||
      now.api_base !== this.target.api_base ||
      now.credential !== this.target.credential
    )
      throw new Error('素材库已切换或插件已停止');
  }
  private async request(route: string, body?: unknown, timeout = 15000) {
    this.check();
    const response = await fetch(this.target.api_base + '/api/v1/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + this.target.credential, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(timeout)]),
    });
    this.check();
    if (response.status === 401 || response.status === 403) throw new Error('素材库连接密钥失效或访问受限');
    if (!response.ok && route.startsWith('ai/')) {
      if (response.status === 400) throw new Error('请检查搜索条件或参考图');
      if (response.status === 404) throw new Error('远程设备不支持 AI 查询');
      throw new Error('远程 AI 搜索暂不可用，请确认对方已开启 AI 搜索并完成索引');
    }
    if (!response.ok) throw new Error('素材不可用或访问受限');
    return response;
  }
  private async get<T>(route: string, body?: unknown, timeout?: number): Promise<T> {
    const response = await this.request(route, body, timeout);
    const result = (await response.json()) as { status: string; data: T };
    this.check();
    if (result.status !== 'success') throw new Error('素材库请求失败');
    return result.data;
  }
  // global_filter 只用于客户端浏览。查询不传解锁票据或回收站标记，仍由目标端执行访问控制。
  skeleton(filter: Schema['ItemListRequest']) {
    return this.get<Schema['ItemSkeletonResponse']>('item/skeleton', filter);
  }
  async ids(filter: import('../ipc-contract').VisualScope & { ids?: string[] } = {}) {
    const page = await this.skeleton(filter);
    return new Set(page.items.map((x) => x.id));
  }
  async list(params: Schema['ItemListRequest']) {
    const { items } = await this.get<{ items: Schema['ItemDto'][] }>('item/list', params);
    return items.map(({ id, name, width, height, tags, categories, star, ext }) => ({ id, name, width, height, tags, categories, star, ext }));
  }
  async requireIds(ids: string[]) {
    const visible = await this.ids({ ids });
    if (!ids.length || ids.some((id) => !visible.has(id))) throw new Error('素材不可用或访问受限');
  }
  aiStatus() {
    return this.get<Schema['AiStatus']>('ai/status', undefined, 4000);
  }
  aiSearch(input: Schema['AiSearchRequest']) {
    return this.get<Schema['AiSearchResult']>('ai/search', input, 40000);
  }
  async thumbnail(id: string, size: 512 | 1024 = 512) {
    const res = await this.request('item/thumbnail?size=' + size + '&id=' + encodeURIComponent(id));
    const bytes = Buffer.from(await res.arrayBuffer());
    this.check();
    return bytes;
  }
  async annotate(body: Pick<Schema['ItemUpdateRequest'], 'id' | 'append_annotation' | 'add_tags' | 'add_categories'>) {
    await this.requireIds([body.id]);
    await this.get<Schema['ItemDto']>('item/update', body);
    return { id: body.id };
  }
  async organize(body: Schema['ItemBatchUpdateRequest']) {
    await this.requireIds(body.ids);
    return this.get<Schema['ItemBatchUpdateResponse']>('item/batch_update', body);
  }
}
