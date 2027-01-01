import { dialog } from 'electron';
import crypto from 'node:crypto';
import type { ServerHandle } from './daemon-lifecycle';
import { getMainWindow } from './window';
import { API_PORT_RANGE, getLibraryRoot, readConfig, setApiPort, setLibraryRoot, writeConfig } from './app-config';
import {
  apiAddress,
  lifecycleState,
  reportFailure,
  SupersededStartError,
  findFreePortInRange,
  openServer,
  stopServerAndWait,
  tryListen,
} from './daemon-lifecycle';

// ---------- 素材库选择 ----------

export async function pickLibrary(): Promise<string | null> {
  const win = getMainWindow();
  if (!win) {
    return null;
  }
  const result = await dialog.showOpenDialog(win, {
    title: '选择素材库目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
}

async function switchLibrary(libPath: string, address: string, admin_token: string): Promise<ServerHandle> {
  // 在等待前就登记这次换库。多个请求共用停机过程，只有最后一个能改配置并启动。
  const stopping = stopServerAndWait();
  const generation = lifecycleState.snapshot().generation;
  try {
    await stopping;
    if (!lifecycleState.isCurrent(generation)) throw new SupersededStartError();
    // 记住当前库并维护历史（最近使用在前、去重、上限 10）：换库下拉经 hawk:list-libraries 直达
    const history = [libPath, ...(readConfig().libraryHistory ?? []).filter((p) => p !== libPath)].slice(0, 10);
    writeConfig({ libraryPath: libPath, libraryHistory: history });
    setLibraryRoot(libPath);
  } catch (error) {
    if (!lifecycleState.isCurrent(generation)) throw new SupersededStartError();
    reportFailure(generation, error instanceof Error ? error.message : String(error));
    throw error;
  }
  return openServer(libPath, address, admin_token);
}

/** 拉起指定素材库的 server（选新目录/历史库/冷启动共用）：端口取自用户配置，admin_token 即选即生成 */
export async function openLibraryAt(libPath: string): Promise<ServerHandle> {
  const admin_token = crypto.randomBytes(32).toString('hex');
  return switchLibrary(libPath, apiAddress(), admin_token);
}

/** 按当前库重启 daemon（设置面板与端口重试共用）。 */
export async function restartCurrent(): Promise<void> {
  const libRoot = getLibraryRoot();
  if (libRoot) {
    await openLibraryAt(libRoot);
  }
}

let portRetry = 0;

/** 端口冲突后的重试：auto 在候选段内挑空闲端口，port 用用户手输（任意 1024–65535）；
 *  写入配置后按当前模式重启。返回错误文案或 null（null = 已重启，就绪经 onServerStarted 通知） */
export async function retryServerPort(request: { mode: 'auto' } | { port: number }): Promise<string | null> {
  const attempt = ++portRetry;
  const generation = lifecycleState.snapshot().generation;
  let port: number;
  if ('mode' in request) {
    const free = await findFreePortInRange();
    if (free === null) {
      return `端口 ${API_PORT_RANGE[0]}–${API_PORT_RANGE[1]} 都已占用，请手动指定其他端口`;
    }
    port = free;
  } else {
    port = request.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      return '端口须为 1024–65535 之间的整数';
    }
    if (!(await tryListen(port))) {
      return `端口 ${port} 已被占用，换一个试试`;
    }
  }
  if (attempt !== portRetry || !lifecycleState.isCurrent(generation)) return '端口重试已取消';
  try {
    setApiPort(port);
    await restartCurrent();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
