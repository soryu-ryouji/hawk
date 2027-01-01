import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  profiles: [] as Array<{ id: string; name: string; library_name: string; url: string; peer_key: string; last_connected_at_ms: number }>,
  target: null as string | null,
  locked: false,
  startedConn: null as { address: string; admin_token: string } | null,
  discovered: [] as Array<{ id: string; name: string; library_name: string; url: string; requires_pairing: boolean; target_library_id: string }>,
  sends: [] as Array<{ channel: string; payload: unknown }>,
}));

vi.mock('./app-config', () => ({
  getLibraryRoot: () => 'library',
  libraryDisplayName: () => '本地库',
  getLanTarget: () => env.target,
  getStoredLanPeer: (id: string) => env.profiles.find((profile) => profile.id === id) ?? null,
  listLanPeers: () => env.profiles,
  removeStoredLanPeer: (id: string) => {
    if (env.target === id) env.target = null;
    env.profiles = env.profiles.filter((profile) => profile.id !== id);
  },
  setLanTarget: (id: string | null) => {
    if (env.locked) throw new Error('locked');
    env.target = id;
  },
  upsertLanPeer: (profile: (typeof env.profiles)[number], activate = false) => {
    if (activate) {
      if (env.locked) throw new Error('locked');
      env.target = profile.id;
    }
    env.profiles = [profile, ...env.profiles.filter((item) => item.id !== profile.id)];
  },
}));
vi.mock('./server', () => ({ getStartedConn: () => env.startedConn }));
vi.mock('./window', () => ({
  getMainWindow: () => ({ webContents: { send: (channel: string, payload: unknown) => env.sends.push({ channel, payload }) } }),
}));
vi.mock('./resource-auth', () => ({ setResourceAuth: vi.fn() }));
vi.mock('./lan', () => ({
  lanAddresses: () => ['192.168.1.7'],
  discoverLanPeers: () => Promise.resolve(env.discovered),
}));

const fetchMock = vi.fn();
let connections: typeof import('./connections');

function response(data: unknown): Response {
  return { ok: true, json: () => Promise.resolve({ status: 'ok', data }) } as Response;
}

function seedTarget(): void {
  env.target = 'peer';
  env.profiles = [
    {
      id: 'peer',
      name: '书房',
      library_name: '设计库',
      url: 'http://192.168.1.8:27375',
      peer_key: 'hk_saved',
      last_connected_at_ms: 100,
    },
  ];
}

beforeEach(async () => {
  vi.resetModules();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  env.profiles = [];
  env.target = null;
  env.startedConn = null;
  env.discovered = [];
  env.sends = [];
  connections = await import('./connections');
});

afterEach(async () => {
  env.locked = false;
  await connections.disconnectCurrent();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('局域网连接恢复', () => {
  it('插件跟随当前库，局域网断线期间拒绝写入，本地库不会接收远端操作', async () => {
    vi.useFakeTimers();
    seedTarget();
    env.startedConn = { address: 'http://127.0.0.1:27371', admin_token: 'local' };
    expect(connections.integrationTarget()).toMatchObject({ id: 'library', label: '本地库' });
    fetchMock.mockResolvedValue(response({ has_library: true }));
    await connections.restoreLanSession();
    expect(connections.integrationTarget()).toMatchObject({ id: 'peer', credential: 'hk_saved' });
    expect(connections.localTarget()).toMatchObject({ id: 'library', credential: 'local', kind: 'local' });
    fetchMock.mockRejectedValue(new Error('offline'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connections.integrationTarget()).toBeNull();
    await connections.disconnectCurrent();
    expect(connections.integrationTarget()?.kind).toBe('local');
  });

  it.each(['forget', 'disconnect'] as const)('本地切换后忽略已过期的 LAN 恢复：%s', async (action) => {
    seedTarget();
    env.startedConn = { address: 'http://127.0.0.1:27371', admin_token: 'local' };
    let resolve!: (value: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((finish) => {
        resolve = finish;
      }),
    );
    const pending = connections.restoreLanSession();
    if (action === 'forget') connections.forgetLanConnection();
    else await connections.disconnectCurrent();
    resolve(response({ has_library: true }));
    expect(await pending).toBeNull();
    expect(env.target).toBeNull();
    expect(env.profiles[0].last_connected_at_ms).toBe(100);
    expect(connections.integrationTarget()?.kind).toBe('local');
    expect(env.sends.some((event) => (event.payload as { kind: string }).kind === 'lan')).toBe(false);
  });

  it.each(['success', 'failure'])('同一设备重连后丢弃上次健康检查的迟到结果：%s', async (result) => {
    vi.useFakeTimers();
    seedTarget();
    fetchMock.mockResolvedValue(response({ has_library: true }));
    await connections.restoreLanSession();
    let finish!: () => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve, reject) => {
        finish = () => (result === 'success' ? resolve(response({ has_library: true })) : reject(new Error('offline')));
      }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const info = { protocol: 3, peer_id: 'peer', name: '新书房', library_name: '新库' };
    fetchMock.mockResolvedValueOnce(response(info));
    await connections.lanConnectWithKey({ url: 'http://192.168.1.17:27375', accessKey: 'new-key' });
    env.sends = [];
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.sends).toEqual([]);
    expect(connections.integrationTarget()).toMatchObject({ api_base: 'http://192.168.1.17:27375', credential: 'new-key' });
    expect(env.profiles[0].peer_key).toBe('new-key');
  });

  it.each(['forget', 'disconnect'] as const)('无本机库时明确撤销资源鉴权并通知渲染进程：%s', async (action) => {
    const auth = await import('./resource-auth');
    seedTarget();
    fetchMock.mockResolvedValue(response({ has_library: true }));
    await connections.restoreLanSession();
    env.sends = [];
    if (action === 'forget') await connections.lanForget('peer');
    else await connections.disconnectCurrent();
    expect(connections.integrationTarget()).toBeNull();
    expect(auth.setResourceAuth).toHaveBeenLastCalledWith();
    expect(env.sends).toEqual([{ channel: 'hawk:connection-changed', payload: null }]);
  });

  it('保存目标失败时不改变当前连接、历史凭证和资源鉴权', async () => {
    seedTarget();
    const auth = await import('./resource-auth');
    fetchMock.mockResolvedValue(response({ has_library: true }));
    await connections.restoreLanSession();
    env.sends = [];
    vi.mocked(auth.setResourceAuth).mockClear();
    env.locked = true;
    fetchMock.mockResolvedValueOnce(response({ protocol: 3, peer_id: 'peer', name: '新设备', library_name: '新库' }));
    await expect(connections.lanConnectWithKey({ url: 'http://192.168.1.17', accessKey: 'new-key' })).rejects.toThrow('locked');
    expect(connections.currentDescriptor()?.credential).toBe('hk_saved');
    expect(env.profiles[0]?.peer_key).toBe('hk_saved');
    expect(auth.setResourceAuth).not.toHaveBeenCalled();
    expect(env.sends).toEqual([]);
  });

  it('手动连接取消后不再向旧目标提交密钥', async () => {
    fetchMock.mockResolvedValueOnce(response({ protocol: 3, peer_id: 'old' })).mockResolvedValue(response({ has_library: true }));
    const pending = connections.lanConnectWithKey({ url: 'http://192.168.1.90', accessKey: 'demo' });
    await connections.disconnectCurrent();
    await expect(pending).rejects.toThrow('已取消');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('取消配对后不再轮询确认结果', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(response({ request_id: 'request', expires_in_seconds: 5 })).mockResolvedValue(response({ protocol: 3, status: 'denied' }));
    const pending = connections
      .lanPair({
        peer: { id: 'peer', name: '设备', library_name: '素材库', url: 'http://192.168.1.10:27375', requires_pairing: true, target_library_id: 'lib' },
      })
      .catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(0);
    await connections.disconnectCurrent();
    await vi.advanceTimersByTimeAsync(700);
    expect(await pending).toMatchObject({ message: '局域网连接已取消' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('切库后不在新 daemon 上撤销上一库的配对密钥', async () => {
    const peer = { id: 'peer', name: '设备', library_name: '素材库', url: 'http://192.168.1.10:27375', requires_pairing: true, target_library_id: 'lib' };
    env.startedConn = { address: 'http://127.0.0.1:27371', admin_token: 'old' };
    fetchMock
      .mockResolvedValueOnce(response({ peer_enabled: true }))
      .mockResolvedValueOnce(response({ id: 'key', access_key: 'device-key' }))
      .mockResolvedValueOnce(response({ peer_id: 'local', name: '本机', library_name: '库', peer_active_port: 27375 }))
      .mockImplementationOnce(async () => {
        connections.forgetLanConnection();
        env.startedConn = { address: 'http://127.0.0.1:27371', admin_token: 'new' };
        throw new Error('offline');
      })
      .mockResolvedValue(response({}));
    await expect(connections.lanPair({ peer })).rejects.toThrow();
    expect(fetchMock.mock.calls.some(([, opts]) => opts.headers.Authorization === 'Bearer new')).toBe(false);
  });

  it('验证保存地址后恢复目标并记录成功时间', async () => {
    seedTarget();
    fetchMock.mockResolvedValue(response({ has_library: true }));

    const restored = await connections.restoreLanSession();

    expect(restored?.kind).toBe('lan');
    expect(restored?.api_base).toBe('http://192.168.1.8:27375');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(env.profiles[0].last_connected_at_ms).toBeGreaterThan(100);
    expect(env.sends.some((event) => event.channel === 'hawk:connection-changed')).toBe(true);
  });

  it('保存地址失效后发现同一设备的新地址，验证密钥再恢复', async () => {
    seedTarget();
    env.discovered = [
      {
        id: 'peer',
        name: '书房新地址',
        library_name: '设计库',
        url: 'http://192.168.1.88:27375',
        requires_pairing: true,
        target_library_id: 'lib',
      },
    ];
    fetchMock.mockImplementation((input: string | URL | Request) => {
      const url = String(input);
      return url.startsWith('http://192.168.1.8:') ? Promise.reject(new Error('offline')) : Promise.resolve(response({ has_library: true }));
    });

    const restored = await connections.restoreLanSession();

    expect(restored?.api_base).toBe('http://192.168.1.88:27375');
    expect(env.profiles[0].url).toBe('http://192.168.1.88:27375');
    expect(env.profiles[0].name).toBe('书房新地址');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('全部候选不可达时恢复返回空，不发成功事件也不更新成功时间', async () => {
    seedTarget();
    fetchMock.mockRejectedValue(new Error('offline'));

    expect(await connections.restoreLanSession()).toBeNull();

    expect(env.target).toBe('peer');
    expect(env.profiles[0].last_connected_at_ms).toBe(100);
    expect(env.sends).toEqual([]);
    expect(connections.currentDescriptor()).toBeNull();
  });

  it('用户点击离线历史设备时明确失败，不再伪报连接成功', async () => {
    seedTarget();
    fetchMock.mockRejectedValue(new Error('offline'));

    await expect(connections.lanConnect('peer')).rejects.toThrow('无法连接局域网设备');

    expect(env.sends).toEqual([]);
    expect(env.profiles[0].last_connected_at_ms).toBe(100);
  });

  it('运行中设备换地址后，监控发现新地址并推送新连接', async () => {
    vi.useFakeTimers();
    seedTarget();
    fetchMock.mockResolvedValue(response({ has_library: true }));
    await connections.restoreLanSession();
    env.discovered = [
      {
        id: 'peer',
        name: '书房',
        library_name: '设计库',
        url: 'http://192.168.1.88:27375',
        requires_pairing: true,
        target_library_id: 'lib',
      },
    ];
    fetchMock.mockImplementation((input: string | URL | Request) => {
      const url = String(input);
      return url.startsWith('http://192.168.1.8:') ? Promise.reject(new Error('offline')) : Promise.resolve(response({ has_library: true }));
    });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(connections.currentDescriptor()?.api_base).toBe('http://192.168.1.88:27375');
    expect(env.profiles[0].url).toBe('http://192.168.1.88:27375');
    expect(env.sends.at(-1)?.payload).toMatchObject({ api_base: 'http://192.168.1.88:27375' });
  });

  it('反向配对只发送实际监听地址，不使用已被占用的配置端口', async () => {
    env.startedConn = { address: 'http://127.0.0.1:27371', admin_token: 'local' };
    fetchMock
      .mockResolvedValueOnce(response({ peer_enabled: true }))
      .mockResolvedValueOnce(response({ id: 'key', access_key: 'device-key' }))
      .mockResolvedValueOnce(
        response({ peer_id: 'local', name: '本机', library_name: '本地库', peer_enabled: true, peer_port: 27375, peer_active_port: 27377 }),
      )
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response({}));
    await expect(
      connections.lanPair({
        peer: {
          id: 'peer',
          name: '新设备',
          library_name: '素材库',
          url: 'http://192.168.1.10:27375',
          requires_pairing: true,
          target_library_id: 'lib',
        },
      }),
    ).rejects.toThrow();
    expect(JSON.parse(fetchMock.mock.calls[3][1].body).reverse.urls).toEqual(['http://192.168.1.7:27377']);
  });

  it('无本地 daemon 时使用单向配对，不创建或携带反向密钥', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/v1/app/lan/pair-requests')) {
        return Promise.resolve(response({ request_id: 'request', expires_in_seconds: 90 }));
      }
      if (url.endsWith('/api/v1/app/lan/pair-requests/request')) {
        return Promise.resolve(response({ protocol: 3, status: 'approved', access_key: 'hk_new', peer_id: 'peer', name: '新设备', library_name: '素材库' }));
      }
      return Promise.resolve(response({ has_library: true }));
    });

    const pending = connections.lanPair({
      peer: {
        id: 'peer',
        name: '新设备',
        library_name: '素材库',
        url: 'http://192.168.1.10:27375',
        requires_pairing: true,
        target_library_id: 'lib',
      },
    });
    await vi.advanceTimersByTimeAsync(700);
    const connected = await pending;

    expect(connected.kind).toBe('lan');
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('reverse');
    expect(env.profiles[0].peer_key).toBe('hk_new');
  });
});

describe('本机局域网密钥', () => {
  it('密钥管理固定使用本机管理员，不向当前浏览的远端发送密钥', async () => {
    vi.useFakeTimers();
    seedTarget();
    env.startedConn = { address: 'http://127.0.0.1:27371', admin_token: 'local-admin' };
    fetchMock.mockResolvedValue(response({ role: 'editor', channel: 'lan_peer', has_library: true }));
    await connections.lanConnect('peer');
    expect(connections.currentDescriptor()?.kind).toBe('lan');
    fetchMock.mockClear();
    await connections.lanCreateKey({ label: '测试' });
    await connections.lanGetKey('k_test');
    await connections.lanDeleteKey('k_test');
    await connections.lanSaveSettings({ enabled: false, port: 27372, peer_enabled: true, peer_port: 27375 });
    const base = env.startedConn.address + '/api/v1/app/lan';
    expect(fetchMock.mock.calls.map(([url, opts]) => [url, opts.method, opts.headers.Authorization])).toEqual([
      [base + '/device-keys', 'POST', 'Bearer local-admin'],
      [base + '/device-keys/k_test', 'GET', 'Bearer local-admin'],
      [base + '/device-keys/k_test', 'DELETE', 'Bearer local-admin'],
      [base, 'PUT', 'Bearer local-admin'],
    ]);
  });
});

describe('局域网地址规范化', () => {
  it('省略端口时补默认 peer 端口', () => {
    expect(connections.normalizeLanURL('192.168.1.5')).toBe('http://192.168.1.5:27375');
    expect(connections.normalizeLanURL('http://192.168.1.5/')).toBe('http://192.168.1.5:27375');
  });

  it('保留显式端口与 https 的默认端口', () => {
    expect(connections.normalizeLanURL('192.168.1.5:28000')).toBe('http://192.168.1.5:28000');
    expect(connections.normalizeLanURL('http://192.168.1.5:80')).toBe('http://192.168.1.5');
    expect(connections.normalizeLanURL('https://example.com')).toBe('https://example.com');
  });
});
