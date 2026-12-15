import { safeStorage } from 'electron';
import { writeConfig, type readConfig } from '../app-config';
import type { PluginChange, PluginState } from '../ipc-contract';
import type { Definition } from './host';
import { active, LibraryAccess, type Current } from './library';
import { defaults, describe, endpoint, listVisionModels, modelName } from './vision';

export function organizer(current: Current, stored: ReturnType<typeof readConfig>['vision']) {
  let settings = stored ?? defaults;
  let secret = stored?.secret;
  let running = false;
  function getKey(url: string) {
    if (!secret || settings.endpoint !== url) return '';
    try {
      return safeStorage.decryptString(Buffer.from(secret, 'base64'));
    } catch {
      throw new Error('无法读取已保存的密钥，请重新填写');
    }
  }
  const definition: Definition = {
    id: 'organize',
    name: 'AI 整理',
    group: 'tools',
    description: '选中图片后右键生成描述、标签、分类和名称。只在执行命令时向下方服务发送缩略图，包含远程库选中的图片。MCP 也可调用。',
    commands: [{ id: 'describe', title: '生成整理建议', scope: 'suggest' }],
    start() {
      const lifetime = new AbortController();
      return {
        state: () => ({ ready: true, status: running ? '正在分析图片…' : settings.model + ' · 右键素材生成建议' }),
        stop: () => lifetime.abort(),
        async run(request, parent) {
          if (running) throw new Error('AI 正在整理其他图片');
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(120000), ...(parent ? [parent] : [])]);
          const access = new LibraryAccess(active(current), current, signal);
          const id = request.ids![0];
          running = true;
          try {
            await access.requireIds([id]);
            const bytes = await access.thumbnail(id);
            const suggestion = await describe(settings, getKey(settings.endpoint), bytes, signal);
            access.check();
            return suggestion;
          } finally {
            running = false;
          }
        },
      };
    },
  };
  return {
    definition,
    state(): PluginState['vision'] {
      return { endpoint: settings.endpoint, model: settings.model, hasKey: !!secret };
    },
    async change(change: Extract<PluginChange, { op: 'vision' | 'visionModels' }>) {
      const url = endpoint(change.op === 'vision' ? change.settings?.endpoint : change.endpoint);
      if (change.key !== undefined && (typeof change.key !== 'string' || change.key.length > 4096 || /[\r\n]/.test(change.key)))
        throw new Error('无效的服务密钥');
      const key = change.key?.trim();
      if (change.op === 'visionModels') return listVisionModels(url, key ?? getKey(url));
      if (running) throw new Error('请等待当前图片处理完成');
      const next = { endpoint: url, model: modelName(change.settings?.model) };
      let encrypted = settings.endpoint === url ? secret : undefined;
      if (key !== undefined) {
        if (key && (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')))
          throw new Error('未找到系统密钥存储，无法保存密钥');
        encrypted = key ? safeStorage.encryptString(key).toString('base64') : undefined;
      }
      writeConfig({ vision: { ...next, ...(encrypted ? { secret: encrypted } : {}) } });
      settings = next;
      secret = encrypted;
    },
  };
}
