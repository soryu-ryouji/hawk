import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testLog = vi.hoisted(() => `${process.env.TEMP || process.env.TMP || '/tmp'}/hawk-daemon-lifecycle-${process.pid}.log`);

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('./paths', () => ({ APP_DIR: process.cwd(), DAEMON_IDENTITY_DIR: testLog, DAEMON_LOG_FILE: testLog }));
vi.mock('./window', () => ({ getMainWindow: () => undefined }));
vi.mock('./app-config', () => ({
  API_PORT_RANGE: [27371, 27380],
  getApiPort: () => 27371,
  writeConfig: vi.fn(),
  setLibraryRoot: vi.fn(),
  getLanTarget: () => null,
  readConfig: () => ({}),
}));
vi.mock('./connections', () => ({ restoreLanSession: vi.fn(async () => false) }));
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
  beforeEach(() => {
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
