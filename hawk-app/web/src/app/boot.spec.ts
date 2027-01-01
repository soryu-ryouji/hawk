// @vitest-environment jsdom
// 启动相位机测试（refactor-plan.md 阶段 2）：相位迁移与 boot 编排接线。
// platform（shell 适配器）与 api 经 mock 注入——分层测试约定的 app 层测试形态。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent } from 'vue';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { useConnectionLabel } from '@/shared/connection';
import { useLibraryStore } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';

enableAutoUnmount(afterEach);

const env = vi.hoisted(() => ({
  hasShell: true,
  initOk: true,
  restartCb: null as null | (() => void),
  startedCb: null as null | ((c: { address: string; admin_token: string }) => void),
  changedCb: null as null | ((c: { api_base: string; credential: string; kind?: 'local' | 'lan'; peer_id?: string; label?: string } | null) => void),
  errorCb: null as null | ((e: { message: string; code?: string; port?: number }) => void),
  lostCb: null as null | ((n: { label: string; peer_id?: string }) => void),
  restoredCb: null as null | ((n: { label: string; peer_id?: string }) => void),
  getConnection: vi.fn<() => Promise<{ api_base: string; credential: string } | null>>().mockResolvedValue(null),
  getConnectionState: vi.fn<() => Promise<{ reconnecting: boolean; label: string | null }>>().mockResolvedValue({ reconnecting: false, label: null }),
  unsubscribe: vi.fn(),
  configureApi: vi.fn(),
  pullError: null as null | { message: string; code?: string; port?: number },
  lanSettingsLoad: vi.fn(() => Promise.resolve()),
  connectEvents: vi.fn((..._args: unknown[]) => vi.fn()),
}));

vi.mock('@/shared/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/api/client')>();
  return {
    ...actual,
    configureApi: env.configureApi,
    initApi: () => (env.initOk ? { api: 'http://127.0.0.1:1', credential: 't' } : null),
  };
});

const apiMocks = vi.hoisted(() => ({
  startupStatus: vi.fn(() => Promise.resolve({ status: 'ready' as const })),
  appInfo: vi.fn(() => Promise.resolve({ role: 'admin', channel: 'loopback', has_library: true })),
  libraryInfo: vi.fn(() => Promise.resolve({ name: '库', path: '/lib' })),
  libraryCounts: vi.fn(() => Promise.resolve({ all: 0, root: 0, trash: 0, untagged: 0, uncategorized: 0 })),
  viewPreferences: vi.fn(() => Promise.resolve({})),
  itemSkeleton: vi.fn(() => Promise.resolve({ items: [], total_size: 0 })),
  folderList: vi.fn(() => Promise.resolve([])),
  categoryList: vi.fn(() => Promise.resolve([])),
  tagList: vi.fn(() => Promise.resolve([])),
  globalFilterList: vi.fn(() => Promise.resolve({ folders: [], categories: [], tags: [] })),
  lockList: vi.fn(() => Promise.resolve({ folders: [], categories: [], tags: [], unlocked: false })),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: apiMocks }));

vi.mock('@/shared/api/events', () => ({ connectEvents: env.connectEvents }));
vi.mock('@/domains/settings', () => ({ useLanSettingsStore: () => ({ load: env.lanSettingsLoad, invalidate: vi.fn() }) }));

vi.mock('@/shared/lib/platform', () => ({
  get hasShell() {
    return env.hasShell;
  },
  isMac: false,
  platform: 'win32',
  shell: {
    onServerRestarting: (cb: () => void) => {
      env.restartCb = cb;
      return env.unsubscribe;
    },
    onServerProgress: () => env.unsubscribe,
    onServerError: (cb: (e: { message: string; code?: string; port?: number }) => void) => {
      env.errorCb = cb;
      return env.unsubscribe;
    },
    onServerStarted: (cb: typeof env.startedCb) => {
      env.startedCb = cb;
      return env.unsubscribe;
    },
    getServerError: () => Promise.resolve(env.pullError),
    getConnection: env.getConnection,
    getConnectionState: env.getConnectionState,
    onConnectionChanged: (cb: typeof env.changedCb) => {
      env.changedCb = cb;
      return env.unsubscribe;
    },
    onConnectionLost: (cb: (n: { label: string; peer_id?: string }) => void) => {
      env.lostCb = cb;
      return env.unsubscribe;
    },
    onConnectionRestored: (cb: (n: { label: string; peer_id?: string }) => void) => {
      env.restoredCb = cb;
      return env.unsubscribe;
    },
    quitApp: () => {},
  },
}));

import { useBoot } from './boot';
import { ApiError } from '@/shared/api/client';

/** 挂载宿主组件取得 useBoot 实例（相位机依赖组件生命周期注册 shell 监听） */
function mountBoot() {
  let boot!: ReturnType<typeof useBoot>;
  const Host = defineComponent({
    setup() {
      boot = useBoot();
      return () => null;
    },
  });
  const host = mount(Host);
  return { ...boot, unmount: () => host.unmount() };
}

/** 逐微任务冲刷（boot 链路全为 microtask，无 timer 依赖） */
async function flush(ticks = 20) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  setActivePinia(createPinia());
  env.hasShell = true;
  env.initOk = true;
  env.restartCb = null;
  env.startedCb = null;
  env.changedCb = null;
  env.errorCb = null;
  env.lostCb = null;
  env.restoredCb = null;
  env.unsubscribe.mockClear();
  env.configureApi.mockClear();
  env.getConnection.mockClear();
  env.getConnectionState.mockClear();
  env.pullError = null;
  env.lanSettingsLoad.mockClear();
  env.connectEvents.mockClear();
  for (const fn of Object.values(apiMocks)) fn.mockClear();
  apiMocks.startupStatus.mockImplementation(() => Promise.resolve({ status: 'ready' as const }));
});

describe('启动相位机', () => {
  it('磁盘目录树尚未返回时，首屏已订阅增量并可以浏览缓存', async () => {
    let release!: (value: never[]) => void;
    apiMocks.folderList.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const boot = mountBoot();
    void boot.runBoot();
    await flush();
    expect(boot.phase.value).toBe('ready');
    expect(env.connectEvents).toHaveBeenCalledBefore(apiMocks.itemSkeleton);
    release([]);
    await flush();
    expect(apiMocks.itemSkeleton).toHaveBeenCalledTimes(1);
  });

  it('Electron 无连接参数进 setup，浏览器进 error（初始判定先于轮询监听）', () => {
    env.initOk = false;
    env.hasShell = true;
    const boot = mountBoot();
    expect(boot.phase.value).toBe('setup');
    expect(boot.bootError.value).toBeNull();

    env.initOk = false;
    env.hasShell = false;
    const boot2 = mountBoot();
    expect(boot2.phase.value).toBe('error');
    expect(boot2.bootError.value).toBe('缺少后端连接参数');
    expect(apiMocks.startupStatus).not.toHaveBeenCalled(); // 不对 error 相位发起注定失败的轮询
  });

  it('runBoot 数据拉取 UNAUTHORIZED：Electron 回引导页 setup', async () => {
    apiMocks.appInfo.mockImplementationOnce(() => Promise.reject(new ApiError('UNAUTHORIZED', '未授权', 401)));
    const boot = mountBoot();
    expect(boot.phase.value).toBe('starting');

    await boot.runBoot();

    expect(boot.phase.value).toBe('setup');
  });

  it('端口被占用（推送）：错误屏带 code/port，供启动屏显示换端口界面', async () => {
    const boot = mountBoot();
    env.errorCb?.({ message: '本地端口 27371 已被占用，本地服务无法启动', code: 'PORT_IN_USE', port: 27371 });
    await flush();
    expect(boot.phase.value).toBe('error');
    expect(boot.bootFailure.value?.code).toBe('PORT_IN_USE');
    expect(boot.bootFailure.value?.port).toBe(27371);
  });

  it('端口被占用（页面订阅晚于失败）：挂载时拉取兜底同样进错误屏', async () => {
    env.pullError = { message: '本地端口 27371 已被占用，本地服务无法启动', code: 'PORT_IN_USE', port: 27371 };
    const boot = mountBoot();
    await flush();
    expect(boot.phase.value).toBe('error');
    expect(boot.bootFailure.value?.code).toBe('PORT_IN_USE');
  });

  it('runBoot 一般失败：进错误屏并保留原因', async () => {
    apiMocks.appInfo.mockImplementationOnce(() => Promise.reject(new Error('daemon 崩了')));
    const boot = mountBoot();
    await boot.runBoot();
    expect(boot.phase.value).toBe('error');
    expect(boot.bootError.value).toBe('daemon 崩了');
  });

  it('server 重启事件：就绪相位立即回落启动屏（换库窗口期不假死）', () => {
    const boot = mountBoot();
    boot.phase.value = 'ready';
    env.restartCb!();
    expect(boot.phase.value).toBe('starting');
  });

  it('切库时立即撤掉旧数据和 SSE，旧首屏响应不能提前就绪，同地址可再次启动', async () => {
    const store = useLibraryStore();
    const taxonomy = useTaxonomyStore();
    let release!: () => void;
    apiMocks.itemSkeleton.mockReturnValueOnce(new Promise((resolve) => (release = () => resolve({ items: [], total_size: 0 }))));
    const boot = mountBoot();
    const conn = { address: 'http://localhost:1', admin_token: 'a' };
    env.startedCb!(conn);
    await flush();
    const disconnect = env.connectEvents.mock.results[0].value;
    expect(store.library?.path).toBe('/lib');
    taxonomy.locks = { folders: ['private'], categories: [], tags: [] };
    env.restartCb!();
    expect(store.library).toBeNull();
    expect(taxonomy.locks.folders).toEqual([]);
    expect(disconnect).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(boot.phase.value).toBe('starting');
    expect(disconnect).toHaveBeenCalledTimes(1);
    env.startedCb!(conn);
    await flush();
    expect(boot.phase.value).toBe('ready');
    expect(env.connectEvents).toHaveBeenCalledTimes(2);
  });

  it('从 LAN 切换本地库时同时更新连接标识，初始快照不得改回去', async () => {
    const display = useConnectionLabel();
    let release!: () => void;
    env.getConnection.mockReturnValueOnce(new Promise((resolve) => (release = () => resolve({ api_base: 'http://localhost:4', credential: 'old' }))));
    const boot = mountBoot();
    env.changedCb!({ api_base: 'http://localhost:2', credential: 'new', kind: 'lan', peer_id: 'remote', label: '书房' });
    await flush();
    expect(display.peerId.value).toBe('remote');
    env.restartCb!();
    env.startedCb!({ address: 'http://localhost:3', admin_token: 'local' });
    release();
    await flush();
    expect(boot.phase.value).toBe('ready');
    expect(display.isLan.value).toBe(false);
    expect(display.peerId.value).toBeNull();
    expect(display.label.value).toBe('我的库');
  });

  it('没有本地库时断开连接会清空页面、凭证和 SSE，相同设备可重新进入', async () => {
    const boot = mountBoot();
    const conn = { api_base: 'http://localhost:2', credential: 'new', kind: 'lan' as const, peer_id: 'remote', label: '书房' };
    env.changedCb!(conn);
    await flush();
    const unsubscribe = env.connectEvents.mock.results[0].value;
    env.changedCb!(null);
    expect(boot.phase.value).toBe('setup');
    expect(useConnectionLabel().peerId.value).toBeNull();
    expect(useLibraryStore().library).toBeNull();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.configureApi).toHaveBeenLastCalledWith(null);
    env.changedCb!(conn);
    await flush();
    expect(boot.phase.value).toBe('ready');
    expect(env.connectEvents).toHaveBeenCalledTimes(2);
  });

  it('连接变更优先于晚到的初始地址、错误与恢复等待快照', async () => {
    let release!: () => void;
    env.getConnection.mockReturnValueOnce(new Promise((resolve) => (release = () => resolve({ api_base: 'http://localhost:1', credential: 'old' }))));
    env.getConnectionState.mockResolvedValueOnce({ reconnecting: true, label: '旧库' });
    env.pullError = { message: '旧连接错误' };
    const boot = mountBoot();
    env.changedCb!({ api_base: 'http://localhost:2', credential: 'new' });
    release();
    await flush();
    expect(env.configureApi).toHaveBeenCalledExactlyOnceWith({ api: 'http://localhost:2', credential: 'new' });
    expect(apiMocks.appInfo).toHaveBeenCalledTimes(1);
    expect(boot.phase.value).toBe('ready');
  });

  it('卸载后撤销所有 IPC 订阅，旧连接与进行中的启动不再创建 SSE', async () => {
    env.getConnection.mockResolvedValueOnce({ api_base: 'http://localhost:1', credential: 'old' });
    const boot = mountBoot();
    const loading = boot.runBoot();
    boot.unmount();
    await loading;
    await flush();
    expect(env.unsubscribe).toHaveBeenCalledTimes(7);
    expect(env.configureApi).not.toHaveBeenCalled();
    expect(env.connectEvents).not.toHaveBeenCalled();
    expect(apiMocks.folderList).not.toHaveBeenCalled();
  });

  it('连接回调只初始化挂载时的 Pinia 实例', async () => {
    const first = useLibraryStore();
    mountBoot();
    setActivePinia(createPinia());
    const second = useLibraryStore();
    env.startedCb!({ address: 'http://localhost:1', admin_token: 'a' });
    await flush();
    expect(first.library?.path).toBe('/lib');
    expect(second.library).toBeNull();
  });

  it('初始快照仍在等待时收到恢复事件，使用原连接且只启动一次', async () => {
    env.getConnection.mockResolvedValueOnce({ api_base: 'http://localhost:3', credential: 'lan' });
    env.getConnectionState.mockResolvedValueOnce({ reconnecting: true, label: '书房' });
    const boot = mountBoot();
    env.restoredCb!({ label: '书房' });
    await flush();
    expect(boot.phase.value).toBe('ready');
    expect(env.configureApi).toHaveBeenCalledExactlyOnceWith({ api: 'http://localhost:3', credential: 'lan' });
    expect(apiMocks.appInfo).toHaveBeenCalledTimes(1);
  });

  it('局域网断线：进入恢复等待；恢复后重新 boot 回主界面', async () => {
    const boot = mountBoot();
    await boot.runBoot();
    expect(boot.phase.value).toBe('ready');

    env.lostCb?.({ label: '客厅的库' });
    expect(boot.phase.value).toBe('reconnecting');
    expect(boot.recoveryLabel.value).toBe('客厅的库');

    env.restoredCb?.({ label: '客厅的库' });
    await flush();
    expect(boot.phase.value).toBe('ready');
    expect(env.connectEvents).toHaveBeenCalledTimes(2);
  });

  it('同一连接断线后收到相同地址的重新连接事件也会重新启动', async () => {
    const boot = mountBoot();
    const conn = { api_base: 'http://localhost:2', credential: 'new', kind: 'lan' as const, peer_id: 'remote', label: '书房' };
    env.changedCb!(conn);
    await flush();
    env.lostCb!({ label: '书房' });
    env.changedCb!(conn);
    await flush();
    expect(boot.phase.value).toBe('ready');
    expect(env.connectEvents).toHaveBeenCalledTimes(2);
  });

  it('页面加载时已在恢复等待：直接进入恢复界面', async () => {
    env.getConnectionState.mockResolvedValueOnce({ reconnecting: true, label: '书房' });
    env.getConnection.mockResolvedValueOnce({ api_base: 'http://localhost:3', credential: 'lan' });
    const boot = mountBoot();
    await flush();
    expect(boot.phase.value).toBe('reconnecting');
    expect(boot.recoveryLabel.value).toBe('书房');
    expect(env.configureApi).toHaveBeenCalledExactlyOnceWith({ api: 'http://localhost:3', credential: 'lan' });
    expect(apiMocks.appInfo).not.toHaveBeenCalled();
    env.restoredCb!({ label: '书房' });
    await flush();
    expect(boot.phase.value).toBe('ready');
  });

  it('Web 轮询响应在卸载后到达不会再启动', async () => {
    env.hasShell = false;
    const boot = mountBoot();
    boot.unmount();
    await flush();
    expect(apiMocks.startupStatus).toHaveBeenCalledTimes(1);
    expect(apiMocks.appInfo).not.toHaveBeenCalled();
  });

  it('Web 会话失效时回到连接页，登录成功后重新轮询', async () => {
    env.hasShell = false;
    apiMocks.startupStatus.mockRejectedValueOnce(new ApiError('UNAUTHORIZED', '会话已失效', 401));
    const boot = mountBoot();
    await flush();
    expect(boot.phase.value).toBe('connect');
    expect(apiMocks.appInfo).not.toHaveBeenCalled();
    boot.phase.value = 'starting';
    await flush();
    expect(boot.phase.value).toBe('ready');
    expect(apiMocks.startupStatus).toHaveBeenCalledTimes(2);
  });

  it('浏览器路径：就绪即轮询 → boot 编排 → 连接 SSE → ready', async () => {
    env.hasShell = false;
    const boot = mountBoot();
    await flush();

    expect(apiMocks.startupStatus).toHaveBeenCalled();
    expect(apiMocks.folderList).toHaveBeenCalled(); // taxonomy 先行
    expect(apiMocks.appInfo).toHaveBeenCalledTimes(1); // runBoot 预检结果直接交给 store.init，不重复请求
    expect(env.connectEvents).toHaveBeenCalledTimes(1);
    expect(boot.phase.value).toBe('ready');
  });

  it('lan.access.changed：刷新 LAN 设置页的 AccessKey 缓存', async () => {
    const boot = mountBoot();
    await boot.runBoot();
    expect(boot.phase.value).toBe('ready');
    const handlers = env.connectEvents.mock.calls[0][0] as import('@/shared/api/events').EventHandlers;

    handlers.onLanAccessChanged();
    await flush();

    expect(env.lanSettingsLoad).toHaveBeenCalledWith(true);
  });
});
