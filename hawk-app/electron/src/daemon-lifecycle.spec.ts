import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testLog = vi.hoisted(() => `${process.env.TEMP || process.env.TMP || '/tmp'}/hawk-daemon-lifecycle-${process.pid}.log`);

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('./paths', () => ({ APP_DIR: process.cwd(), DAEMON_IDENTITY_DIR: testLog, DAEMON_LOG_FILE: testLog }));
const send = vi.hoisted(() => vi.fn());
vi.mock('./window', () => ({ getMainWindow: () => ({ webContents: { send } }) }));
vi.mock('./app-config', () => ({
  API_PORT_RANGE: [27371, 27380],
  getApiPort: () => 27371,
  writeConfig: vi.fn(),
  setLibraryRoot: vi.fn(),
  getLanTarget: vi.fn(() => null),
  getLibraryRoot: () => '/original',
  setApiPort: vi.fn(),
  readConfig: () => ({}),
}));
vi.mock('./connections', () => ({ restoreLanSession: vi.fn(async () => null), currentDescriptor: vi.fn(() => null) }));
vi.mock('./cache-path', async (load) => ({ ...(await load<typeof import('./cache-path')>()), migrateDir: vi.fn() }));
vi.mock('./plugins/bridge', () => ({ startAiBridge: vi.fn(async () => undefined) }));
vi.mock('./resource-auth', () => ({ setResourceAuth: vi.fn() }));

type MockChild = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: () => boolean;
};

function child(): ChildProcess {
  const value = new EventEmitter() as MockChild;
  value.stdout = new EventEmitter();
  value.stderr = new EventEmitter();
  value.exitCode = null;
  value.signalCode = null;
  value.kill = () => {
    value.exitCode = 0;
    value.emit('exit', 0);
    value.emit('close');
    return true;
  };
  return value as unknown as ChildProcess;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('daemon lifecycle connection authority', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const connections = await import('./connections');
    vi.mocked(connections.currentDescriptor).mockReturnValue(null);
    vi.useFakeTimers();
    process.env.HAWK_DAEMON_EXE = 'test-daemon';
    vi.mocked(spawn)
      .mockReset()
      .mockImplementation(() => child());
  });

  afterEach(async () => {
    const lifecycle = await import('./daemon-lifecycle');
    lifecycle.stopServer();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env.HAWK_DAEMON_EXE;
    await rm(testLog, { force: true, maxRetries: 5, retryDelay: 20 });
  });

  it('does not reset the foreground LAN session while restarting a local daemon', async () => {
    const connections = await import('./connections');
    const lifecycle = await import('./daemon-lifecycle');
    const session = await import('./library-session');
    vi.mocked(connections.currentDescriptor).mockReturnValue({
      kind: 'lan',
      remote: true,
      label: 'other',
      api_base: 'http://other',
      credential: 'key',
      peer_id: 'new',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ data: { status: 'ready' } })),
    );
    await session.restartCurrent();
    await vi.advanceTimersByTimeAsync(200);
    expect(lifecycle.getStartedConn()).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });

  it('a failed config write does not leave the renderer waiting for a daemon', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const session = await import('./library-session');
    const config = await import('./app-config');
    vi.mocked(config.writeConfig).mockImplementationOnce(() => {
      throw new Error('config full');
    });
    await expect(session.openLibraryAt('/library')).rejects.toThrow('config full');
    expect(lifecycle.getServerFailure()?.message).toContain('config full');
    expect(send).toHaveBeenLastCalledWith('hawk:server-error', expect.objectContaining({ message: 'config full' }));
    expect(spawn).not.toHaveBeenCalled();
  });

  it('a superseded cache migration does not move files or reopen the old library', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const cache = await import('./cache');
    const paths = await import('./cache-path');
    const config = await import('./app-config');
    const handle = await lifecycle.openServer('/original', 'http://127.0.0.1:0', 'initial');
    const exit = handle.child.kill.bind(handle.child);
    handle.child.kill = vi.fn(() => true);
    const moving = cache.changeCacheParent(testLog + '-target');
    lifecycle.stopServer();
    exit();
    expect(await moving).toContain('取消');
    expect(paths.migrateDir).not.toHaveBeenCalled();
    expect(config.writeConfig).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('discards a port retry after a stop during the asynchronous port check', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const session = await import('./library-session');
    const config = await import('./app-config');
    const pending = session.retryServerPort({ mode: 'auto' });
    lifecycle.stopServer();
    expect(await pending).toContain('取消');
    expect(config.setApiPort).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('keeps startup alive when a valid long scan is still responding', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ data: { status: 'starting', processed: 1 } })),
    );
    await lifecycle.openServer('/slow', 'http://127.0.0.1:27371', 'token');
    await vi.advanceTimersByTimeAsync(121_000);
    expect(lifecycle.getServerFailure()).toBeNull();
    expect(lifecycle.lifecycleState.snapshot().phase).toBe('starting');
    expect(send).toHaveBeenCalledWith('hawk:server-progress', expect.objectContaining({ processed: 1 }));
  });

  it('spawn 异步失败后只触发 close，重试不再等不存在的 exit', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const handle = await lifecycle.openServer('/missing', 'http://127.0.0.1:0', 'before');
    handle.child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
    handle.child.emit('close', -1);
    handle.child.kill = vi.fn(() => false);
    const pending = lifecycle.stopServerAndWait(100).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(120);
    expect(await pending).toBeUndefined();
    expect(handle.child.kill).not.toHaveBeenCalled();
  });

  it('aborts the pending startup request immediately when stopped', async () => {
    const pending = deferred<Response>();
    const request = vi.fn((_url: string, _options: RequestInit) => pending.promise);
    vi.stubGlobal('fetch', request);
    const lifecycle = await import('./daemon-lifecycle');
    await lifecycle.openServer('/old', 'http://127.0.0.1:27371', 'old');
    await vi.advanceTimersByTimeAsync(200);
    const signal = request.mock.calls[0][1].signal;
    lifecycle.stopServer();
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out a stalled startup, reaps its child and ignores late progress', async () => {
    const pending = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => pending.promise),
    );
    const lifecycle = await import('./daemon-lifecycle');
    const handle = await lifecycle.openServer('/stalled', 'http://127.0.0.1:27371', 'token');
    await vi.advanceTimersByTimeAsync(120_000);
    pending.resolve(Response.json({ data: { status: 'starting' } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(lifecycle.getServerFailure()?.message).toContain('无响应');
    expect(send.mock.calls.map(([channel]) => channel)).toEqual(['hawk:server-error']);
    expect(handle.child.exitCode).toBe(0);
    expect(lifecycle.getStartedConn()).toBeNull();
  });

  it('does not count malformed HTTP 200 responses as startup progress', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not JSON')),
    );
    const lifecycle = await import('./daemon-lifecycle');
    await lifecycle.openServer('/broken', 'http://127.0.0.1:27371', 'token');
    await vi.advanceTimersByTimeAsync(121_000);
    expect(lifecycle.getServerFailure()?.message).toContain('无响应');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('closes the private pipe and waits for the real exit before switching libraries', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const session = await import('./library-session');
    const active = child();
    const exit = active.kill.bind(active);
    active.kill = vi.fn(() => false);
    const pipe = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    Object.defineProperty(active, 'stdin', { value: pipe });
    vi.mocked(spawn).mockImplementationOnce(() => active);
    await lifecycle.openServer('/first', 'http://127.0.0.1:0', 'initial');
    const pending = session.openLibraryAt('/next');
    await vi.advanceTimersByTimeAsync(0);
    const earlyStart = vi.mocked(spawn).mock.calls.length;
    exit();
    await pending;
    expect(earlyStart).toBe(1);
    const [, args, options] = vi.mocked(spawn).mock.calls[0];
    expect(args).toContain('--exit-on-stdin-close');
    expect(options?.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(pipe.destroy).toHaveBeenCalledOnce();
    expect(active.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('preserves a live handle on stop timeout and does not start a replacement', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const session = await import('./library-session');
    const config = await import('./app-config');
    const handle = await lifecycle.openServer('/busy', 'http://127.0.0.1:0', 'old');
    const finish = handle.child.kill.bind(handle.child);
    handle.child.kill = vi.fn(() => false);
    const result = session.openLibraryAt('/new').catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(8100);
    expect(await result).toBeInstanceOf(Error);
    expect(config.writeConfig).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(lifecycle.getServerFailure()?.message).toContain('停止');
    handle.child.kill = vi.fn(finish);
    lifecycle.stopServer();
    expect(handle.child.kill).toHaveBeenCalledOnce();
  });

  it('releases the AI bridge when spawn throws synchronously', async () => {
    const bridge = await import('./plugins/bridge');
    const stub = { env: { HAWK_AI_PORT: '', HAWK_AI_TOKEN: '' }, stop: vi.fn() };
    vi.mocked(bridge.startAiBridge).mockResolvedValueOnce(stub);
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });
    const lifecycle = await import('./daemon-lifecycle');
    await expect(lifecycle.openServer('/bad', 'http://127.0.0.1:27371', 'a')).rejects.toThrow('spawn failed');
    expect(stub.stop).toHaveBeenCalledOnce();
    expect(lifecycle.lifecycleState.snapshot().phase).toBe('failed');
  });

  it('keeps a newly connected LAN session when an older automatic restore completes empty', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const config = await import('./app-config');
    const connections = await import('./connections');
    const auth = await import('./resource-auth');
    vi.mocked(config.getLanTarget).mockReturnValueOnce('old');
    const old = deferred<null>();
    vi.mocked(connections.restoreLanSession).mockImplementationOnce(() => old.promise);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ data: { status: 'ready' } })),
    );
    await lifecycle.openServer('/local', 'http://127.0.0.1:27371', 'token');
    await vi.advanceTimersByTimeAsync(200);
    expect(connections.restoreLanSession).toHaveBeenCalledOnce();
    vi.mocked(connections.currentDescriptor).mockReturnValue({
      kind: 'lan',
      remote: true,
      label: 'other',
      api_base: 'http://other',
      credential: 'key',
      peer_id: 'new',
    });
    old.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(auth.setResourceAuth).not.toHaveBeenCalledWith('http://127.0.0.1:27371', 'token');
    expect(send.mock.calls.map(([channel]) => channel)).not.toContain('hawk:server-started');
  });

  it('does not take down a LAN session when the background local daemon exits', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const connections = await import('./connections');
    const auth = await import('./resource-auth');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ data: { status: 'ready' } })),
    );
    const handle = await lifecycle.openServer('/local', 'http://127.0.0.1:27371', 'token');
    await vi.advanceTimersByTimeAsync(200);
    vi.mocked(connections.currentDescriptor).mockReturnValue({
      kind: 'lan',
      remote: true,
      label: 'other',
      api_base: 'http://other',
      credential: 'key',
      peer_id: 'new',
    });
    vi.mocked(auth.setResourceAuth).mockClear();
    send.mockClear();
    handle.child.kill();
    expect(lifecycle.getStartedConn()).toBeNull();
    expect(lifecycle.getServerFailure()?.message).toContain('异常退出');
    expect(auth.setResourceAuth).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('reports the actual bound port and clears obsolete auth after failure', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const auth = await import('./resource-auth');
    const handle = await lifecycle.openServer('/busy', 'http://127.0.0.1:27372', 'token');
    handle.child.emit('exit', 4);
    expect(lifecycle.getServerFailure()).toMatchObject({ code: 'PORT_IN_USE', port: 27372 });
    expect(auth.setResourceAuth).toHaveBeenLastCalledWith();
  });

  it('shares a pending stop and only starts the last requested library', async () => {
    const lifecycle = await import('./daemon-lifecycle');
    const session = await import('./library-session');
    const config = await import('./app-config');
    const first = await lifecycle.openServer('/first', 'http://127.0.0.1:0', 'first-token');
    const finish = first.child.kill.bind(first.child);
    first.child.kill = vi.fn(() => true);
    const old = session.openLibraryAt('/old').catch((error: unknown) => error);
    const latest = session.openLibraryAt('/latest');
    await vi.advanceTimersByTimeAsync(0);
    const startsBeforeExit = vi.mocked(spawn).mock.calls.length;
    finish();
    const [superseded, current] = await Promise.all([old, latest]);
    expect(startsBeforeExit).toBe(1);
    expect(superseded).toBeInstanceOf(Error);
    expect(config.setLibraryRoot).toHaveBeenCalledExactlyOnceWith('/latest');
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(current.child).toBe(vi.mocked(spawn).mock.results[1].value);
  });

  it('rejects an old ready response after a new connection is ready', async () => {
    const old = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        if (String(input).includes('27371')) return old.promise;
        return Promise.resolve(new Response(JSON.stringify({ data: { status: 'ready' } }), { status: 200 }));
      }),
    );
    const lifecycle = await import('./daemon-lifecycle');
    await lifecycle.openServer('/old', 'http://127.0.0.1:27371', 'old-token');
    await vi.advanceTimersByTimeAsync(200);
    lifecycle.stopServer();
    await lifecycle.openServer('/new', 'http://127.0.0.1:27372', 'new-token');
    await vi.advanceTimersByTimeAsync(200);
    expect(lifecycle.getStartedConn()).toEqual({ address: 'http://127.0.0.1:27372', admin_token: 'new-token' });

    old.resolve(new Response(JSON.stringify({ data: { status: 'ready' } }), { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(lifecycle.getStartedConn()).toEqual({ address: 'http://127.0.0.1:27372', admin_token: 'new-token' });
  });

  it('does not spawn a server after its start was superseded', async () => {
    const bridge = await import('./plugins/bridge');
    const delayed = deferred<Awaited<ReturnType<typeof bridge.startAiBridge>>>();
    const oldBridge = { env: { HAWK_AI_PORT: '', HAWK_AI_TOKEN: '' }, stop: vi.fn() };
    const newBridge = { env: { HAWK_AI_PORT: '', HAWK_AI_TOKEN: '' }, stop: vi.fn() };
    vi.mocked(bridge.startAiBridge)
      .mockImplementationOnce(() => delayed.promise)
      .mockResolvedValue(newBridge);
    const lifecycle = await import('./daemon-lifecycle');
    const oldStart = lifecycle.openServer('/old', 'http://127.0.0.1:27371', 'old-token');
    await lifecycle.openServer('/new', 'http://127.0.0.1:27372', 'new-token');
    const rejected = expect(oldStart).rejects.toThrow('新的连接请求取代');
    delayed.resolve(oldBridge);
    await rejected;
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(oldBridge.stop).toHaveBeenCalledOnce();
    expect(newBridge.stop).not.toHaveBeenCalled();
  });
});
