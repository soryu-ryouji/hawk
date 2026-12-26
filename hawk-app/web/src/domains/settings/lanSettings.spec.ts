// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import SettingsLanKeys from './components/SettingsLanKeys.vue';

const qr = vi.hoisted(() => vi.fn());
vi.mock('qrcode', () => ({ toDataURL: qr }));

const env = vi.hoisted(() => ({
  lanGetSettings: vi.fn(),
  lanSaveSettings: vi.fn(),
  lanCreateKey: vi.fn(),
  lanDeleteKey: vi.fn(),
  lanGetKey: vi.fn(),
  lanAddresses: vi.fn(),
}));

vi.mock('@/shared/lib/platform', () => ({
  hasShell: true,
  shell: env,
}));

import { useLanSettingsStore } from './lanSettings';

const dto = {
  enabled: false,
  port: 27372,
  peer_enabled: true,
  peer_port: 27375,
  peer_id: 'peer_local',
  target_library_id: 'lib_local',
  name: '本机',
  library_name: '本机库',
  keys: [
    {
      id: 'key_local',
      label: '配对设备',
      created_at_ms: 1,
      peer_id: 'peer_remote',
    },
  ],
  active: false,
  peer_active: true,
  peer_active_port: 27376,
};

beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
  env.lanAddresses.mockResolvedValue(['192.168.0.2']);
  env.lanGetSettings.mockResolvedValue(dto);
});

describe('useLanSettingsStore', () => {
  it('本机 LAN 配置走 Loopback IPC，多个面板同时加载只请求一次', async () => {
    const store = useLanSettingsStore();

    await Promise.all([store.load(), store.load(), store.load()]);

    expect(env.lanGetSettings).toHaveBeenCalledTimes(1);
    expect(store.error).toBeNull();
    expect(store.loaded).toBe(true);
    expect(store.peerPort).toBe(27375);
    expect(store.keys).toEqual(dto.keys);

    await store.load();
    expect(env.lanGetSettings).toHaveBeenCalledTimes(1);
  });

  it('创建返回明文供弹窗使用，密钥列表只保留一份元数据', async () => {
    const store = useLanSettingsStore();
    const key = { ...dto.keys[0], access_key: 'test-secret-1234' };
    // 先收到事件重载，随后才收到创建响应。
    await store.load();
    env.lanCreateKey.mockResolvedValue(key);
    expect(await store.addDeviceKey(key.label)).toEqual(key);
    expect(env.lanCreateKey).toHaveBeenCalledWith({ label: key.label });
    expect(store.keys).toEqual(dto.keys);
    expect(JSON.stringify(store.$state)).not.toContain(key.access_key);
    expect(await store.removeDeviceKey(key.id)).toBe(true);
    expect(env.lanDeleteKey).toHaveBeenCalledWith(key.id);
    expect(store.keys).toEqual([]);
  });

  it('首次开启 Web 自动签发一把密钥，保存设置只传开关和端口', async () => {
    const store = useLanSettingsStore();
    env.lanGetSettings.mockResolvedValueOnce({ ...dto, keys: [] });
    await store.load();
    env.lanCreateKey.mockResolvedValue({ ...dto.keys[0], access_key: 'dummy-generated' });
    env.lanSaveSettings.mockResolvedValue({ ...dto, enabled: true, active: true, active_port: 27372 });
    expect(await store.save({ enabled: true })).toBe(true);
    expect(env.lanCreateKey).toHaveBeenCalledExactlyOnceWith({ label: '局域网访问' });
    expect(env.lanSaveSettings).toHaveBeenCalledExactlyOnceWith({ enabled: true, port: 27372, peer_enabled: true, peer_port: 27375 });
    expect(store.keys).toEqual(dto.keys);
  });

  it('密钥事件触发的旧读取不会回滚已应用的更改，原值不重复提交', async () => {
    const store = useLanSettingsStore();
    await store.load();
    let finish!: (value: typeof dto) => void;
    env.lanGetSettings.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const refresh = store.load(true);
    env.lanSaveSettings.mockResolvedValueOnce({ ...dto, port: 28002 });
    expect(await store.save({ port: 28002 })).toBe(true);
    finish(dto);
    await refresh;
    expect(store.port).toBe(28002);
    expect(store.loading).toBe(false);
    expect(await store.save({ port: 28002 })).toBe(true);
    expect(env.lanSaveSettings).toHaveBeenCalledOnce();
  });

  it('切换素材库时丢弃旧库的读取与写入结果', async () => {
    const store = useLanSettingsStore();
    await store.load();
    const old = store.load(true);
    env.lanSaveSettings.mockResolvedValueOnce({ ...dto, port: 28002 });
    const save = store.save({ port: 28002 });
    store.invalidate();
    await old;
    expect(await save).toBe(false);
    expect(store.port).toBeUndefined();
    expect(store.keys).toEqual([]);
    expect(store.loaded).toBe(false);
    env.lanGetSettings.mockResolvedValueOnce({ ...dto, target_library_id: 'next', keys: [], port: 28004 });
    await store.load();
    expect(store.targetLibraryId).toBe('next');
    expect(store.port).toBe(28004);
  });
});

describe('连接密钥弹窗', () => {
  it('二维码使用实际直连端口，只有弹窗打开时读取并保留明文', async () => {
    const key = { ...dto.keys[0], access_key: 'only-in-dialog' };
    env.lanGetKey.mockResolvedValue(key);
    qr.mockResolvedValue('qr-image');
    const pane = mount(SettingsLanKeys);
    try {
      await flushPromises();
      expect(env.lanGetKey).not.toHaveBeenCalled();
      await pane.get('button[title="显示二维码"]').trigger('click');
      await flushPromises();
      expect(env.lanGetKey).toHaveBeenCalledExactlyOnceWith(key.id);
      expect(JSON.parse(String(qr.mock.calls[0][0]))).toMatchObject({
        access_key: key.access_key,
        target_library_id: dto.target_library_id,
        lan_endpoints: ['http://192.168.0.2:27376'],
      });
      expect(document.querySelector('.secret-value')?.textContent).toBe(key.access_key);
      document.querySelector<HTMLButtonElement>('.key-actions .primary')?.click();
      await flushPromises();
      expect(document.querySelector('.key-dialog')).toBeNull();
      expect(JSON.stringify(useLanSettingsStore().$state)).not.toContain(key.access_key);
    } finally {
      pane.unmount();
    }
  });

  it('密钥留空时由 daemon 随机生成，禁止过短的自定义值', async () => {
    env.lanCreateKey.mockResolvedValue({ id: 'new', label: '新设备', access_key: 'generated-secret', created_at_ms: 2 });
    const pane = mount(SettingsLanKeys);
    try {
      await flushPromises();
      await pane
        .findAll('button')
        .find((button) => button.text() === '创建密钥')!
        .trigger('click');
      const button = document.querySelector<HTMLButtonElement>('.key-actions .primary')!;
      const input = document.querySelector<HTMLInputElement>('#lan-key-secret')!;
      expect(document.querySelector('.key-error')).toBeNull();
      input.value = 'too short';
      input.dispatchEvent(new Event('input'));
      await flushPromises();
      expect(button.disabled).toBe(true);
      expect(document.querySelector('.key-error')?.textContent).toContain('12 个字符');
      input.value = '';
      input.dispatchEvent(new Event('input'));
      await flushPromises();
      expect(button.disabled).toBe(false);
      expect(document.querySelector('.key-error')).toBeNull();
      button.click();
      await flushPromises();
      expect(env.lanCreateKey).toHaveBeenCalledExactlyOnceWith({ label: '连接密钥 2' });
      expect(document.querySelector('.secret-value')?.textContent).toBe('generated-secret');
    } finally {
      pane.unmount();
    }
  });
});
