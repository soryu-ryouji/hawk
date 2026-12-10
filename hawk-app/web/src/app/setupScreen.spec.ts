// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';

const env = vi.hoisted(() => {
  const saved = [
    { id: 'study', name: '书房 Mac', library_name: '设计库', url: 'http://192.168.1.8:27375', last_connected_at_ms: 2 },
    { id: 'living', name: '客厅 Mac', library_name: '照片库', url: 'http://192.168.1.9:27375', last_connected_at_ms: 1 },
  ];
  const discovered = [
    { id: 'study', name: '书房 Mac', library_name: '设计库', url: 'http://192.168.1.8:27375', requires_pairing: true, target_library_id: 'lib-1' },
    { id: 'new', name: '新设备', library_name: '素材库', url: 'http://192.168.1.10:27375', requires_pairing: true, target_library_id: 'lib-2' },
  ];
  const connection = { api_base: 'http://192.168.1.8:27375', credential: 'hk', label: '书房 Mac（设计库）', remote: true, kind: 'lan' as const };
  return {
    saved,
    discovered,
    connection,
    selectLibrary: vi.fn(() => Promise.resolve(false)),
    lanPeers: vi.fn(() => Promise.resolve({ peers: saved })),
    lanDiscover: vi.fn(() => Promise.resolve({ peers: discovered })),
    lanConnect: vi.fn(() => Promise.resolve(connection)),
    lanPair: vi.fn(() => Promise.resolve(connection)),
    lanConnectWithKey: vi.fn(() => Promise.resolve(connection)),
  };
});

vi.mock('@/shared/lib/platform', () => ({ hasShell: true, shell: env }));

import SetupScreen from './screens/SetupScreen.vue';

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

describe('SetupScreen', () => {
  it('启动即加载在线与历史设备，并按 id 去重', async () => {
    const screen = mount(SetupScreen);
    await flush();

    expect(env.lanPeers).toHaveBeenCalledTimes(1);
    expect(env.lanDiscover).toHaveBeenCalledTimes(1);
    expect(screen.findAll('.device-row')).toHaveLength(3);
    expect(screen.text()).toContain('在线设备');
    expect(screen.text()).toContain('最近连接');
    expect(screen.text()).toContain('客厅 Mac');
    expect(screen.text()).not.toContain('不会把素材导入专有仓库');
    expect(screen.text().match(/书房 Mac/g)).toHaveLength(1);
  });

  it('在线已保存设备直接连接，新设备走配对，离线历史也可重连', async () => {
    const screen = mount(SetupScreen);
    await flush();
    const rows = screen.findAll('.device-row');

    await rows
      .find((row) => row.text().includes('书房 Mac'))!
      .find('button')
      .trigger('click');
    await flush();
    expect(env.lanConnect).toHaveBeenCalledWith('study');

    await rows
      .find((row) => row.text().includes('新设备'))!
      .find('button')
      .trigger('click');
    await flush();
    expect(env.lanPair).toHaveBeenCalledWith({ peer: env.discovered[1] });

    await rows
      .find((row) => row.text().includes('客厅 Mac'))!
      .find('button')
      .trigger('click');
    await flush();
    expect(env.lanConnect).toHaveBeenCalledWith('living');
    expect(screen.emitted('selected')).toHaveLength(3);
  });
});
