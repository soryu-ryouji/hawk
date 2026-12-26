// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { reactive } from 'vue';
import type { LanPeer } from '@/shared/types';

const shellMock = vi.hoisted(() => ({
  lanPair: vi.fn((_input: { peer: LanPeer }) =>
    Promise.resolve({ api_base: 'http://192.168.1.2:27375', credential: 't', label: '目标', remote: true, kind: 'lan', peer_id: 'peer' }),
  ),
  lanPeers: vi.fn(() => Promise.resolve({ peers: [] })),
  lanForget: vi.fn(() => Promise.resolve()),
  lanDiscover: vi.fn((): Promise<{ peers: LanPeer[] }> => Promise.resolve({ peers: [] })),
  lanConnectWithKey: vi.fn(() =>
    Promise.resolve({ api_base: 'http://127.0.0.1:3000', credential: 't', label: '目标', remote: true, kind: 'lan', peer_id: 'peer' }),
  ),
}));

vi.mock('@/shared/lib/platform', () => ({ shell: shellMock }));
vi.mock('@/shared/connection', () => ({
  ipcMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

import { useLanStore } from './index';

describe('useLanStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('忘记设备时保留失败原因，重试成功后清除', async () => {
    const store = useLanStore();
    shellMock.lanForget.mockRejectedValueOnce(new Error('设备不可用'));
    await store.forget('peer');
    expect(store.error).toBe('设备不可用');
    await store.forget('peer');
    expect(store.error).toBeNull();
    expect(shellMock.lanPeers).toHaveBeenCalledTimes(1);
  });

  it('connectWithKey 仅向 IPC 传地址与访问密钥', async () => {
    const store = useLanStore();
    const ok = await store.connectWithKey('100.64.0.12:27375', 'secret-key');
    expect(ok).toBe(true);
    expect(shellMock.lanConnectWithKey).toHaveBeenCalledWith({ url: '100.64.0.12:27375', accessKey: 'secret-key' });
  });

  it('扫描失败后清空旧在线结果，避免把失效设备继续标为在线', async () => {
    const peer: LanPeer = {
      id: 'peer',
      name: '目标',
      library_name: '库',
      url: 'http://192.168.1.2:27375',
      requires_pairing: true,
      target_library_id: 'lib_target',
    };
    shellMock.lanDiscover.mockResolvedValueOnce({ peers: [peer] }).mockRejectedValueOnce(new Error('扫描失败'));
    const store = useLanStore();

    await store.scan();
    expect(store.discovered).toEqual([peer]);
    await store.scan();

    expect(store.discovered).toEqual([]);
    expect(store.error).toBe('扫描失败');
  });

  it('pair 向 IPC 传纯对象，避免 Vue Proxy 触发 DataCloneError', async () => {
    const peer = reactive<LanPeer>({
      id: 'peer',
      name: '目标',
      library_name: '库',
      url: 'http://192.168.1.2:27375',
      requires_pairing: true,
      target_library_id: 'lib_target',
    });

    const store = useLanStore();
    await store.pair(peer);

    const payload = shellMock.lanPair.mock.calls[0][0];
    expect(() => structuredClone(payload)).not.toThrow();
    expect(payload.peer).not.toBe(peer);
    expect(payload.peer).toEqual({
      id: 'peer',
      name: '目标',
      library_name: '库',
      url: 'http://192.168.1.2:27375',
      requires_pairing: true,
      target_library_id: 'lib_target',
    });
  });
});
