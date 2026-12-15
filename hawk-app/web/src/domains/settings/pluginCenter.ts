import { computed } from 'vue';
import { usePluginStore } from '@/shared/lib/plugins';
import type { PluginState } from '@/shared/types';
import { useLibraryStore } from '@/domains/library';
import { useLanSettingsStore } from './lanSettings';

// 应用级插件由 Electron 管理，按库共享的服务由 daemon 管理。面板只渲染已注册的贡献。
export interface PluginEntry extends PluginState {
  disabled: boolean;
  toggle(): Promise<void>;
}
export function usePluginCenter() {
  const plugins = usePluginStore();
  const library = useLibraryStore();
  const lan = useLanSettingsStore();
  const local = computed(() => library.role === 'admin');
  const services = computed<PluginEntry[]>(() => {
    const entries: PluginEntry[] = plugins.snapshot.list.map((p) => ({
      ...p,
      disabled: plugins.busy || !!p.remote,
      toggle: () => plugins.change({ op: 'toggle', id: p.id, enabled: !p.enabled }),
    }));
    if (local.value)
      entries.push(
        {
          id: 'web',
          group: 'connections',
          name: '局域网网站访问',
          description: '使用浏览器和连接密钥访问本机素材库。可在「网络」中管理密钥与地址。',
          enabled: lan.enabled,
          port: lan.activePort,
          ready: !!lan.activePort,
          error: lan.enabled ? (lan.webError ?? undefined) : undefined,
          disabled: !lan.loaded || lan.saving,
          toggle: () => lan.toggle('web', !lan.enabled),
        },
        {
          id: 'peer',
          group: 'connections',
          name: 'Hawk 远程访问',
          description: '允许其他 Hawk 设备发现并直连本机素材库。关闭后仍可主动连接其他设备。',
          enabled: lan.peerEnabled,
          port: lan.activePeerPort,
          ready: !!lan.activePeerPort,
          error: lan.peerError ?? undefined,
          disabled: !lan.loaded || lan.saving,
          toggle: () => lan.toggle('peer', !lan.peerEnabled),
        },
      );
    return entries;
  });
  const groups = computed(() => {
    const external = { label: '本地插件', items: services.value.filter((p) => p.group === 'external') };
    const builtins = [
      { label: '智能工具', items: services.value.filter((p) => p.group === 'tools') },
      { label: '连接与采集', items: services.value.filter((p) => p.group === 'connections') },
    ];
    return external.items.length ? [external, ...builtins] : [...builtins, external];
  });
  return { groups, local, lan, plugins };
}
