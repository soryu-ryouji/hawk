// hawk-daemon 进程管理：二进制解析、空闲端口预选、拉起（先监听后索引的就绪轮询）/回收、换库。
// 业务数据一律走 REST，握手全程正规 HTTP（无 stdout 私有协议）。
import { app } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { APP_DIR, DAEMON_IDENTITY_DIR, DAEMON_LOG_FILE } from './paths';
import { getMainWindow } from './window';
import { API_PORT_RANGE, getApiPort, getLanTarget, readConfig } from './app-config';
import { IPC, PORT_IN_USE, type ServerConn, type ServerFailure } from './ipc-contract';
import { currentDescriptor, restoreLanSession } from './connections';
import { startAiBridge } from './plugins/bridge';
import type { startAi } from './plugins/ai';
import { setResourceAuth } from './resource-auth';
import { LifecycleStateStore } from './lifecycle-state';

export const lifecycleState = new LifecycleStateStore();

export class SupersededStartError extends Error {
  constructor() {
    super('daemon 启动已被新的连接请求取代');
  }
}

let aiProvider: ReturnType<typeof startAi> | undefined;
export function setAiProvider(service: typeof aiProvider) {
  aiProvider = service;
}

const isDev = !app.isPackaged;

/** daemon 端口占用退出码。 */
const PORT_IN_USE_EXIT_CODE = 4;

export interface ServerHandle {
  generation: number;
  child: ChildProcess;
  address: string;
  admin_token: string;
  markStopped(): void;
}

let server: ServerHandle | null = null;
/** 已就绪 server 的连接参数（ready 时写入，停服/换库时清空）；页面加载晚于就绪时事件会丢，
 *  渲染进程经 hawk:server-conn / remoteGetConnection 主动拉取兜底 */
let startedConn: ServerConn | null = null;

/** 最近一次启动/运行失败（拉取兜底：daemon 端口占用会在页面订阅 IPC 之前就退出，
 *  只靠推送会丢事件——渲染进程挂载时经 getServerFailure 主动拉一次）。
 *  每次新拉起尝试开始时清空，避免展示上次的旧错误 */
let lastFailure: ServerFailure | null = null;

export function getServerFailure(): ServerFailure | null {
  return lastFailure;
}

export function getStartedConn(): ServerConn | null {
  return startedConn;
}

function resolveServerCommand(): { command: string; args: string[] } {
  if (process.env.HAWK_DAEMON_EXE) {
    return { command: process.env.HAWK_DAEMON_EXE, args: [] };
  }
  const exe = process.platform === 'win32' ? 'hawk-daemon.exe' : 'hawk-daemon';
  if (isDev) {
    // 开发态：Go 构建产物（hawk-daemon/hawk-daemon(.exe)）；兼容旧目录里的临时产物
    const candidates = [
      path.join(APP_DIR, '..', 'hawk-daemon', exe),
      path.join(APP_DIR, '..', 'hawk-daemon', 'bin', exe),
      // CI 先跑 build-server 把二进制放进 resources，再跑 UI 自检
      path.join(APP_DIR, 'resources', 'hawk-daemon', exe),
    ];
    const existing = candidates.filter((bin) => fs.existsSync(bin)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (existing.length > 0) {
      return { command: existing[0], args: [] };
    }
    throw new Error('未找到 hawk-daemon 构建产物，请先在 hawk-daemon/ 执行 go build -o hawk-daemon.exe .');
  }
  // 打包态：extraResources 携带的 Go 二进制（见 scripts/build-server.mjs）
  return { command: path.join(process.resourcesPath, 'hawk-daemon', exe), args: [] };
}

/** 本机 daemon 的监听地址：端口取自用户配置（config.toml apiPort，默认 27371）。
 *  daemon 严格绑定这个端口，冲突时交给启动屏处理。
 */
export function apiAddress(): string {
  return `http://127.0.0.1:${getApiPort()}`;
}

/** 端口能否绑定（环回）：换端口前的预检，真正的裁决在 daemon 的严格绑定 */
export function tryListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** 在候选段内挑第一个空闲端口；全占返回 null */
export async function findFreePortInRange(): Promise<number | null> {
  for (let port = API_PORT_RANGE[0]; port <= API_PORT_RANGE[1]; port += 1) {
    if (await tryListen(port)) {
      return port;
    }
  }
  return null;
}

/** LAN web 查看托管的前端产物：与 loadMainPage 同一目录（dev 与打包形态路径一致）。
 *  打包态 web/dist 经 asarUnpack 落在 app.asar.unpacked 物理路径——后端读不到 asar 内部 */
function webDistDir(): string {
  const dist = path.join(APP_DIR, 'web', 'dist');
  if (!isDev) {
    const unpacked = dist.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
    if (fs.existsSync(unpacked)) {
      return unpacked;
    }
  }
  return dist;
}

/**
 * 就绪通知（每次 server 就绪一次）：上次浏览的是远端库时先尝试恢复会话，再通知渲染进程。
 * 恢复成功时 connection-changed 已把 API 指向目标 daemon，渲染进程首个注水即远端库（不先闪本地库）；
 * 失败/无记录则按本地库通知。恢复期间停服/换库时用 startedConn 身份比对废弃本次通知。
 */
async function notifyReady(): Promise<void> {
  const conn = startedConn;
  if (!conn || currentDescriptor()?.remote) {
    return;
  }
  if (getLanTarget()) {
    // 局域网直连不依赖服务器：上一轮浏览另一台 hawk-app 时优先恢复同一目标。
    getMainWindow()?.webContents.send(IPC.serverProgress, { phase: 'restore-lan', processed: 0, total: 0 });
    if (await restoreLanSession(() => startedConn === conn)) {
      return;
    }
    if (startedConn !== conn || currentDescriptor()?.remote) {
      return;
    }
  }
  setResourceAuth(conn.address, conn.admin_token);
  getMainWindow()?.webContents.send(IPC.serverStarted, conn);
}

// 本机 daemon 的失败要能主动查询，但不能打断正在浏览的远端库。
export function reportFailure(generation: number, message: string, failure?: Omit<ServerFailure, 'message'>): void {
  if (!lifecycleState.fail(generation, message)) return;
  startedConn = null;
  lastFailure = { message, ...failure };
  if (currentDescriptor()?.remote) return;
  setResourceAuth();
  getMainWindow()?.webContents.send(IPC.serverError, lastFailure);
}

/**
 * 拉起 hawk-daemon：监听端口、初始索引后台构建（正规 HTTP 握手，无 stdout 私有协议）。
 * 页面已先行加载并显示应用内启动屏，此处不再等待就绪——进度/就绪/错误经 IPC 事件推送：
 *   hawk:server-progress（starting 阶段进度）→ hawk:server-started（就绪，含地址与 admin_token）→ hawk:server-error（失败原因）。
 * spawn 失败、异常退出（stopServer 除外）、停滞 120s 超时就 hawk:server-error。
 */
async function startServer(generation: number, libPath: string, address: string, admin_token: string): Promise<ServerHandle> {
  const { command, args } = resolveServerCommand();
  // 全局缓存父目录（设置面板「存储」配置；未配置用系统默认）
  const cacheParent = readConfig().cacheParent;
  const spawnArgs = [
    ...args,
    'local',
    libPath,
    '--port',
    String(new URL(address).port),
    '--web-dist',
    webDistDir(),
    ...(cacheParent ? ['--cache-parent', cacheParent] : []),
    '--identity-dir',
    DAEMON_IDENTITY_DIR,
    '--exit-on-stdin-close',
  ];
  // 闭包级标志：有意停止（换库/应用设置重启）时抑制 exit 广播——旧子进程终止可能晚于
  // 新 server 的拉起，全局标志会被新一轮复位，造成误报异常退出
  let intentionalExit = false;
  const bridge = await startAiBridge(() => (startedConn?.admin_token === admin_token ? aiProvider : undefined)).catch((e) => {
    console.warn('远程 AI 接口不可用', e);
    return undefined;
  });
  if (!lifecycleState.isCurrent(generation)) {
    bridge?.stop();
    throw new SupersededStartError();
  }
  let child: ChildProcess;
  try {
    child = spawn(command, spawnArgs, {
      env: {
        ...process.env,
        HAWK_ADMIN_TOKEN: admin_token,
        HAWK_AI_TOKEN: '',
        HAWK_AI_PORT: '',
        HAWK_APP_DIR: path.dirname(process.execPath),
        HAWK_UPDATE_SCRIPT: isDev ? path.join(APP_DIR, 'resources', 'update.ps1') : path.join(process.resourcesPath, 'update.ps1'),
        ...bridge?.env,
      },
      // stdin 为独占的生命周期管道。Windows 上直接 kill 不会执行 Go 的退出清理。
      stdio: ['pipe', 'pipe', 'pipe'],
      // GUI 进程拉起控制台子进程：不隐藏会在 Windows 上弹出黑窗口
      windowsHide: true,
    });
  } catch (error) {
    bridge?.stop();
    throw error;
  }
  // 子进程启动失败或先退出时，管道可能已经断开。最终状态以子进程事件为准。
  child.stdin?.on('error', () => {});
  // daemon 日志落盘（每次拉起截断重写，只看当次会话）；日志失败不阻断启动
  let logStream: fs.WriteStream | null = null;
  try {
    fs.mkdirSync(path.dirname(DAEMON_LOG_FILE), { recursive: true });
    logStream = fs.createWriteStream(DAEMON_LOG_FILE, { flags: 'w' });
    logStream.on('error', () => {});
  } catch {
    logStream = null;
  }
  // spawn 失败时可能只触发 error 和 close，不会触发 exit。
  child.once('close', () => {
    if (server?.child === child) server = null;
    logStream?.end();
    bridge?.stop();
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    logStream?.write(chunk);
    if (isDev) {
      process.stdout.write(chunk);
    }
  });

  let stderrTail = '';
  let poll: ReturnType<typeof setInterval> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let lastProgressAt = Date.now();
  const startup = new AbortController();
  const finishStartup = () => {
    clearInterval(poll);
    clearInterval(watchdog);
    startup.abort();
  };
  const fail = (message: string, failure?: Omit<ServerFailure, 'message'>) => {
    finishStartup();
    if (!intentionalExit) reportFailure(generation, message, failure);
  };
  const failStartup = (message: string) => {
    fail(message);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };

  // 留 stderr 尾部用于报错；开发态同时转发到终端
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4000);
    if (isDev) {
      process.stderr.write(chunk);
    }
  });
  child.on('error', (error) => {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    fail(`hawk-daemon 启动失败: ${error.message}${missing ? '（安装包缺少 hawk-daemon，请重新安装完整版本）' : ''}`);
  });
  child.on('exit', (code) => {
    if (!intentionalExit) {
      // 端口占用（daemon 退出码 4 / 固定文案）：交给渲染进程的端口冲突界面处理，
      // 不要甩 stderr 给用户也不自动换端口（端口的唯一所有者是壳层，见上）
      const port = Number(new URL(address).port);
      if (code === PORT_IN_USE_EXIT_CODE || stderrTail.includes(PORT_IN_USE)) {
        fail(`本地端口 ${port} 已被占用，本地服务无法启动`, { code: PORT_IN_USE, port });
        return;
      }
      fail(`hawk-daemon 异常退出（退出码 ${code}）${stderrTail.trim() ? `\n${stderrTail.trim()}` : ''}`);
    }
  });

  let polling = false;
  poll = setInterval(async () => {
    if (!lifecycleState.isCurrent(generation) || startup.signal.aborted) {
      finishStartup();
      return;
    }
    if (polling) return;
    polling = true;
    try {
      const res = await fetch(`${address}/api/v1/app/startup`, {
        signal: startup.signal,
        headers: { authorization: `Bearer ${admin_token}` },
      });
      if (!res.ok) {
        return; // 服务已监听但未到可查询状态，继续轮询
      }
      const body = (await res.json()) as { data?: { status: string; phase?: string; processed?: number; total?: number; message?: string } };
      if (!lifecycleState.isCurrent(generation) || startup.signal.aborted) return;
      const state = body.data;
      if (state?.status === 'starting') {
        // 长时间索引可以持续，只接受有效的启动响应续期。
        lastProgressAt = Date.now();
        if (currentDescriptor()?.remote) return;
        getMainWindow()?.webContents.send(IPC.serverProgress, {
          phase: state.phase || 'scan',
          processed: state.processed || 0,
          total: state.total || 0,
        });
        return;
      }
      if (state?.status === 'ready') {
        finishStartup();
        const conn = { address, admin_token };
        if (!lifecycleState.ready(generation, conn)) {
          return;
        }
        lastFailure = null;
        startedConn = conn;
        void notifyReady();
      } else if (state?.status === 'error') {
        failStartup(state.message || 'hawk-daemon 初始索引构建失败');
      }
    } catch {
      // 连接拒绝：server 尚未监听，继续轮询
    } finally {
      polling = false;
    }
  }, 200);
  // 只有完整的 startup 状态能刷新计时，响应头或无效正文不能无限续期。
  watchdog = setInterval(() => {
    if (Date.now() - lastProgressAt >= 120_000) {
      failStartup('hawk-daemon 启动无响应，疑似卡死');
    }
  }, 1000);

  const handle = {
    generation,
    child,
    address,
    admin_token,
    markStopped() {
      intentionalExit = true;
      finishStartup();
    },
  };
  // spawn 与登记句柄之间不能有 await，否则下一次停机会漏掉新进程。
  server = handle;
  return handle;
}

export async function openServer(libPath: string, address: string, admin_token: string): Promise<ServerHandle> {
  const generation = lifecycleState.begin(libPath);
  lastFailure = null;
  try {
    const handle = await startServer(generation, libPath, address, admin_token);
    if (!lifecycleState.isCurrent(generation)) throw new SupersededStartError();
    return handle;
  } catch (error) {
    if (!lifecycleState.isCurrent(generation)) throw new SupersededStartError();
    reportFailure(generation, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

function beginServerStop(): ServerHandle | null {
  lifecycleState.stop();
  startedConn = null;
  lastFailure = null;
  if (!currentDescriptor()?.remote) setResourceAuth();
  server?.markStopped();
  return server;
}

/** 退出超时时的强制回收。正常切库、重启与退出都等待 daemon 自行清理。 */
export function stopServer(): void {
  const current = beginServerStop();
  if (current && current.child.exitCode === null && current.child.signalCode === null) current.child.kill('SIGKILL');
}

let stopping: Promise<void> | null = null;

/** 收到退出事件前保留原句柄。超时后阻止启动第二个 daemon，后续停机仍能重试。 */
export function stopServerAndWait(timeoutMs = 8_000): Promise<void> {
  if (!currentDescriptor()?.remote) getMainWindow()?.webContents.send(IPC.serverRestarting);
  const current = beginServerStop();
  if (stopping) return stopping;
  if (!current) return Promise.resolve();
  stopping = waitForExit(current, timeoutMs)
    .then(() => {
      if (server === current) server = null;
    })
    .catch((error: Error) => {
      if (server === current) reportFailure(lifecycleState.snapshot().generation, error.message);
      throw error;
    })
    .finally(() => {
      stopping = null;
    });
  return stopping;
}

async function waitForExit(current: ServerHandle, timeoutMs: number): Promise<void> {
  const { child } = current;
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const clear = () => {
      clearTimeout(timeout);
      child.off('exit', finish);
      child.off('close', finish);
    };
    const finish = () => {
      clear();
      resolve();
    };
    const timeout = setTimeout(() => {
      clear();
      reject(new Error('等待 hawk-daemon 停止超时，已取消本次操作'));
    }, timeoutMs);
    child.once('exit', finish);
    child.once('close', finish);
    try {
      // 不写入任何内容。关掉本端让 daemon 读到 EOF；必须等到 exit/close 才能启动下一个进程。
      if (child.stdin) child.stdin.destroy();
      else child.kill();
    } catch (error) {
      clear();
      reject(error);
    }
  });
  const port = Number(new URL(current.address).port);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tryListen(port)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
