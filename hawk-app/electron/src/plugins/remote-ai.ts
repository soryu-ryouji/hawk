import type { PluginState } from '../ipc-contract';
import type { LibraryAccess } from './library';
import { querySchema, rankedIds, scopeSchema, type Search } from './tools';

// 参考图只发送移除元数据后的缩略图。库内相似搜索只传 ID，分析和排序交给库主机。
async function preview(bytes: Uint8Array) {
  const { default: sharp } = await import('sharp');
  return (
    await sharp(bytes, { limitInputPixels: 64000000 })
      .autoOrient()
      .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 })
      .toBuffer()
  ).toString('base64');
}

export function remoteSearch(access: LibraryAccess): Search {
  return async (input, view = {}) => {
    access.check();
    const query = querySchema.parse(input);
    const filter = scopeSchema.parse(view);
    const data = 'image' in query ? { image: await preview(query.image) } : query;
    const result = await access.aiSearch({ ...data, view: filter });
    access.check();
    return rankedIds.parse(result.ids);
  };
}

export async function remoteAiState(access: LibraryAccess): Promise<PluginState> {
  const plugin: PluginState = {
    id: 'ai',
    group: 'tools',
    name: 'AI 搜索',
    remote: true,
    enabled: false,
    ready: false,
    description: '由「' + access.target.label + '」提供索引和推理。可在库主机的「设置 → 插件」中开启 AI 搜索，本机无需下载模型。',
  };
  try {
    const state = await access.aiStatus();
    plugin.enabled = state.enabled === true;
    plugin.ready = plugin.enabled && state.ready === true;
    if (typeof state.progress === 'number' && state.progress >= 0 && state.progress <= 1) plugin.progress = state.progress;
    plugin.status = !plugin.enabled ? '远程设备未开启' : plugin.ready ? '远程索引可用' : '远程索引准备中';
  } catch {
    access.check();
    plugin.error = '远程 AI 服务不可用';
  }
  return plugin;
}
