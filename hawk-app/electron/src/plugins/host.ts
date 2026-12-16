import { z } from 'zod';
import type { PluginState, CommandRequest, PluginCommand, MetadataSuggestion } from '../ipc-contract';
const field = z.string().trim().max(80);
const suggestion: z.ZodType<MetadataSuggestion> = z
  .object({
    description: z.string().trim().max(2000).default(''),
    tags: z.array(field).max(20).default([]),
    category: field.default(''),
    name: field.default(''),
  })
  .refine((value) => !!(value.description || value.tags.some(Boolean) || value.category || value.name));
export interface Runtime {
  run?(request: CommandRequest, signal?: AbortSignal): Promise<unknown>;
  stop(): void;
  state(): Partial<Pick<PluginState, 'status' | 'port' | 'error' | 'progress' | 'ready'>>;
}
export interface Definition {
  group: PluginState['group'];
  id: string;
  name: string;
  description?: string;
  commands?: PluginCommand[];
  version?: string;
  defaultOn?: boolean;
  start(): Runtime | Promise<Runtime>;
}

// 服务只允许一个运行实例。启动失败隔离，偏好写入失败时释放新实例。
export class PluginHost {
  private definitions = new Map<string, Definition>();
  private running = new Map<string, Runtime>();
  private errors = new Map<string, string>();
  private changing = new Set<string>();
  private closed = false;
  register(def: Definition) {
    if (this.definitions.has(def.id)) throw new Error('插件已安装');
    this.definitions.set(def.id, def);
  }
  remove(id: string) {
    if (this.definitions.get(id)?.group !== 'external' || this.changing.has(id)) throw new Error('无法移除该插件');
    this.running.get(id)?.stop();
    this.running.delete(id);
    this.errors.delete(id);
    this.definitions.delete(id);
  }
  async run(request: CommandRequest, signal?: AbortSignal) {
    const service = this.running.get(request.plugin);
    const command = this.definitions.get(request.plugin)?.commands?.find((c) => c.id === request.command);
    if (!service?.run || !command) throw new Error('插件已停用或命令不存在');
    if (command.scope === 'selection' && !request.ids?.length) throw new Error('请先选择素材');
    if (command.scope === 'search' && !request.input?.trim()) throw new Error('请先输入搜索内容');
    if (command.scope !== 'suggest') return service.run(request, signal);
    if (request.ids?.length !== 1) throw new Error('每次建议需指定一张素材');
    const result = suggestion.safeParse(await service.run(request, signal));
    if (!result.success) throw new Error('整理建议格式无效，请检查模型或插件输出');
    return result.data;
  }
  list(): PluginState[] {
    return [...this.definitions.values()].map(({ id, group, name, description, commands, version }) => {
      const service = this.running.get(id);
      return { id, group, name, description, commands, version, enabled: !!service, error: this.errors.get(id), ...service?.state() };
    });
  }
  async boot(enabled: Record<string, boolean>) {
    await Promise.all(
      [...this.definitions.values()].map(async (def) => {
        if (enabled[def.id] ?? def.defaultOn)
          await this.toggle(def.id, true).catch(() => {
            /* 已记录到插件状态 */
          });
      }),
    );
  }
  async toggle(id: string, enabled: boolean, save?: () => void) {
    const plugin = this.definitions.get(id);
    if (!plugin || this.closed || this.changing.has(id)) throw new Error('插件不可用或正在切换');
    this.changing.add(id);
    const active = this.running.get(id);
    try {
      if (enabled && !active) {
        const next = await plugin.start();
        try {
          if (this.closed) throw new Error('程序已关闭');
          save?.();
        } catch (e) {
          next.stop();
          throw e;
        }
        this.running.set(id, next);
      } else if (!enabled) {
        save?.();
        active?.stop();
        this.running.delete(id);
      }
      this.errors.delete(id);
    } catch (e) {
      this.errors.set(id, e instanceof Error ? e.message : String(e));
      throw e;
    } finally {
      this.changing.delete(id);
    }
  }
  close() {
    this.closed = true;
    for (const service of this.running.values()) service.stop();
    this.running.clear();
  }
}
