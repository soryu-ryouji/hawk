// 白名单 IPC：窗口控制、素材库选择/历史、局域网地址、文件管理器/剪贴板、退出。
// 业务数据一律走 REST，不经 IPC（更新通道的注册在 updater.ts）。
import { app, clipboard, dialog, ipcMain, nativeImage, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { cacheAction } from './remote-cache';
import type { RemoteCacheRequest, ConnectionDescriptor } from './ipc-contract';
import { APP_ICON } from './paths';
import fs from 'node:fs';
import path from 'node:path';
import { getMainWindow, setQuitting } from './window';
import { getOpenAtLogin, setOpenAtLogin } from './auto-start';
import { getCloseAction, getLibraryRoot, listLibraries, removeLibraryHistory, setCloseAction } from './app-config';
import { SupersededStartError, openLibraryAt, pickLibrary, getStartedConn, getServerFailure, restartCurrent, retryServerPort } from './server';
import { API_PORT_RANGE, getApiPort, setApiPort } from './app-config';
import {
  connectionState,
  currentDescriptor,
  disconnectCurrent,
  forgetLanConnection,
  lanDiscover,
  lanPair,
  lanConnect,
  lanConnectWithKey,
  lanPeers,
  lanForget,
  lanSpeedTest,
  lanPairRequests,
  lanClients,
  lanGetSettings,
  lanSaveSettings,
  lanCreateKey,
  lanGetKey,
  lanDeleteKey,
  lanDecidePairRequest,
} from './connections';
import type { LanPeer, LanKeyRequest, PutLanBody, RemoteFile, SaveFileRequest } from './ipc-contract';
import { changeCacheParent, currentCacheParent } from './cache';
import { lanAddresses } from './lan';
import { IPC } from './ipc-contract';
import { downloadRemoteItem, stageDragFile } from './file-download';

export function registerIpc(): void {
  // 真正退出应用（启动错误屏的「退出 hawk」按钮）：置放行标志后退出，回收 server
  ipcMain.handle(IPC.quitApp, () => {
    setQuitting();
    app.quit();
  });

  // 自绘标题栏的窗口控制（无边框窗口没有原生按钮）
  ipcMain.handle(IPC.winMinimize, () => getMainWindow()?.minimize());
  ipcMain.handle(IPC.winMaximizeToggle, () => {
    const win = getMainWindow();
    if (!win) {
      return false;
    }
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return win.isMaximized();
  });
  ipcMain.handle(IPC.winClose, () => getMainWindow()?.close());

  // 关窗行为偏好（config.toml 持久化，主进程为唯一事实来源；渲染层经 IPC 读写）
  ipcMain.handle(IPC.closeActionGet, () => getCloseAction());
  ipcMain.handle(IPC.closeActionSet, (_event, action: string) => {
    if (action !== 'exit' && action !== 'tray') {
      throw new Error('未知关窗行为');
    }
    setCloseAction(action);
  });

  ipcMain.handle(IPC.openAtLoginGet, () => getOpenAtLogin());
  ipcMain.handle(IPC.openAtLoginSet, (_event, enabled: unknown) => setOpenAtLogin(enabled));

  ipcMain.handle(IPC.selectLibrary, async (): Promise<boolean> => {
    const selected = await pickLibrary();
    if (!selected) {
      return false;
    }
    // 用户显式选本地库：丢掉内存中的局域网连接与上次目标，下次启动不再自动恢复浏览会话
    forgetLanConnection();
    try {
      // 端口/token 即选即生成；页面切应用内启动屏，就绪经 hawk:server-started 通知
      await openLibraryAt(selected);
      return true;
    } catch (error) {
      if (error instanceof SupersededStartError) return false;
      // 失败时留在引导页并给出可见错误，而不是让 IPC 静默 reject
      dialog.showErrorBox('hawk-daemon 启动失败', String(error instanceof Error ? error.message : error));
      return false;
    }
  });

  ipcMain.handle(IPC.listLibraries, () => listLibraries());

  ipcMain.handle(IPC.openLibrary, async (_event, libPath: unknown): Promise<boolean> => {
    // 只接受历史记录内的路径（与目录选择框等效的白名单）
    if (typeof libPath !== 'string' || !listLibraries().libraries.some((l) => l.path === libPath)) {
      return false;
    }
    // 同 selectLibrary：切到本地库即丢掉局域网连接与上次目标
    forgetLanConnection();
    try {
      await openLibraryAt(libPath);
      return true;
    } catch (error) {
      if (error instanceof SupersededStartError) return false;
      dialog.showErrorBox('hawk-daemon 启动失败', String(error instanceof Error ? error.message : error));
      return false;
    }
  });

  ipcMain.handle(IPC.openLibraryFolder, (_event, libPath: unknown) => {
    // 与 openLibrary 同规约：只接受历史记录内的路径（打开目录本身，非 reveal 到父目录）
    if (typeof libPath !== 'string' || !listLibraries().libraries.some((l) => l.path === libPath)) {
      return;
    }
    void shell.openPath(libPath);
  });

  ipcMain.handle(IPC.removeLibrary, (_event, libPath: unknown) => {
    // 与 openLibrary 同规约：只接受历史记录内的路径
    if (typeof libPath !== 'string' || !listLibraries().libraries.some((l) => l.path === libPath)) {
      return listLibraries();
    }
    return removeLibraryHistory(libPath);
  });

  // 缓存目录（设置面板「存储」分区）：查询当前值 / 选目录 / 校验并迁移（内部停旧 server、搬迁、重启）
  ipcMain.handle(IPC.cacheDirGet, () => currentCacheParent());
  ipcMain.handle(IPC.cacheDirPick, async () => {
    const win = getMainWindow();
    if (!win) {
      return null;
    }
    const result = await dialog.showOpenDialog(win, {
      title: '选择缓存目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle(IPC.cacheDirChange, async (_event, dir: unknown) => {
    if (typeof dir !== 'string') {
      return '非法目录';
    }
    return changeCacheParent(dir);
  });

  ipcMain.handle(IPC.lanAddresses, () => lanAddresses());

  // 当前已就绪的 server 连接（未就绪 null）：页面（重）加载晚于 server-started 事件时的竞态兜底
  ipcMain.handle(IPC.serverConn, () => getStartedConn());

  // 最近一次启动失败：daemon 端口占用会在页面订阅 IPC 之前退出，只靠推送会丢事件
  ipcMain.handle(IPC.serverErrorGet, () => getServerFailure());

  ipcMain.handle(IPC.remoteCache, async (event, request: RemoteCacheRequest) => {
    const target = currentDescriptor();
    if (
      !target?.remote ||
      event.sender !== getMainWindow()?.webContents ||
      !['status', 'clear', 'choose', 'configure', 'pin', 'unpin'].includes(request?.action)
    )
      throw new Error('请先连接远程素材库');
    const { action, enabled, limitGB, id, path: rel } = request;
    if (action === 'choose') {
      const selected = await dialog.showOpenDialog({ title: '选择远程缓存目录', properties: ['openDirectory', 'createDirectory'] });
      if (target !== currentDescriptor()) throw new Error('素材库已切换');
      if (!selected.canceled && selected.filePaths[0]) return cacheAction(target, { action: 'configure', directory: selected.filePaths[0] });
      return cacheAction(target, { action: 'status' });
    }
    if ((enabled !== undefined && typeof enabled !== 'boolean') || (limitGB !== undefined && (!Number.isFinite(limitGB) || limitGB <= 0 || limitGB > 65536)))
      throw new Error('缓存设置无效');
    if (
      (action === 'pin' || action === 'unpin' || id !== undefined) &&
      (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || typeof rel !== 'string' || !rel)
    )
      throw new Error('素材无效');
    return cacheAction(target, { action, ...(enabled !== undefined ? { enabled } : {}), ...(limitGB !== undefined ? { limitGB } : {}), id, path: rel });
  });

  let prepared: { token: string; target: ConnectionDescriptor; files: string[]; expires: number } | undefined;
  let generation = 0;
  ipcMain.handle(IPC.prepareDrag, async (event, items: RemoteFile[], unlock?: string) => {
    const target = currentDescriptor();
    if (
      !target?.remote ||
      event.sender !== getMainWindow()?.webContents ||
      !Array.isArray(items) ||
      !items.length ||
      (unlock !== undefined && typeof unlock !== 'string')
    )
      return null;
    const serial = ++generation;
    prepared = undefined;
    const files: string[] = [];
    const dir = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'hawk-drag-'));
    try {
      for (const item of items) {
        files.push(await stageDragFile(target, item, path.join(dir, String(files.length)), unlock));
        if (serial !== generation || target !== currentDescriptor()) return null;
      }
      const token = randomUUID();
      prepared = { token, target, files, expires: Date.now() + 5000 };
      return token;
    } catch {
      return null;
    } finally {
      const cleanup = () => void fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      if (prepared?.files === files) setTimeout(cleanup, 120000).unref();
      else cleanup();
    }
  });
  ipcMain.on(IPC.dragFiles, (event, paths: unknown, remoteToken?: string, preview?: unknown) => {
    if (event.sender !== getMainWindow()?.webContents) return;
    if (remoteToken) {
      const drag = prepared;
      prepared = undefined;
      if (
        drag &&
        drag.token === remoteToken &&
        drag.target === currentDescriptor() &&
        Date.now() < drag.expires &&
        drag.files.every((file) => fs.existsSync(file))
      ) {
        event.sender.send(IPC.dragFiles, drag.files);
        event.sender.startDrag({ file: drag.files[0], files: drag.files, icon: dragIcon(preview) });
      }
      return;
    }
    const root = getLibraryRoot();
    if (event.sender !== getMainWindow()?.webContents || currentDescriptor()?.kind !== 'local' || !root || !Array.isArray(paths) || !paths.length) return;
    try {
      const base = fs.realpathSync(root);
      const files: string[] = [];
      for (const rel of paths) {
        if (typeof rel !== 'string' || path.isAbsolute(rel) || rel.includes(':') || rel.split(/[\\/]/).includes('..')) return;
        const file = path.resolve(base, rel);
        const relative = path.relative(base, fs.realpathSync(file));
        if (path.isAbsolute(relative) || /^(?:\.\.|\.hawk)(?:[\\/]|$)/i.test(relative) || !fs.lstatSync(file).isFile()) return;
        files.push(file);
      }
      // 系统拖回本窗口时仅携带 Files，供 preload 核对本次拖出的真实路径。
      event.sender.send(IPC.dragFiles, files);
      event.sender.startDrag({ file: files[0], files, icon: dragIcon(preview) });
    } catch (error) {
      console.warn('无法拖出原文件', error);
    }
  });

  ipcMain.handle(IPC.showInFinder, (_event, relPath: unknown) => {
    const abs = resolveLibraryPath(relPath);
    if (abs) {
      shell.showItemInFolder(abs);
    }
  });

  // 打开库内文件夹本身（侧栏文件夹右键；区别 showInFinder 的定位到父级）
  ipcMain.handle(IPC.openFolder, (_event, relPath: unknown) => {
    const abs = resolveLibraryPath(relPath);
    if (abs && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      void shell.openPath(abs);
    }
  });

  // 重启当前 server（存储方案/端口等设置变更后调用；restartCurrent 先切启动屏再重建）
  ipcMain.handle(IPC.restartServer, () => restartCurrent());

  // 本地 API 端口（设置面板「网络 → 本地服务」；启动屏端口冲突界面）
  ipcMain.handle(IPC.apiPortGet, () => ({ port: getApiPort(), range: API_PORT_RANGE }));
  ipcMain.handle(IPC.apiPortSet, (_event, port: unknown) => {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
      return '端口须为 1024–65535 之间的整数';
    }
    setApiPort(port);
    return null;
  });
  ipcMain.handle(IPC.serverRetryPort, (_event, request: unknown) => {
    const req = request as { mode?: unknown; port?: unknown } | null;
    if (req && req.mode === 'auto') {
      return retryServerPort({ mode: 'auto' });
    }
    if (req && typeof req.port === 'number') {
      return retryServerPort({ port: req.port });
    }
    return '非法端口参数';
  });

  // 复制文件路径到剪贴板（预览右键菜单；复制图片在渲染进程经 Web Clipboard API 完成，无 IPC）
  ipcMain.handle(IPC.copyPath, async (_event, relPath: unknown) => {
    const abs = resolveLibraryPath(relPath);
    if (abs) {
      await clipboard.writeText(abs);
    }
  });

  ipcMain.handle(IPC.saveFile, async (_event, value: unknown): Promise<'saved' | 'cancelled'> => {
    const request = parseSaveFileRequest(value);
    const target = currentDescriptor();
    if (!target?.remote) {
      throw new Error('仅远程素材需要另存为');
    }
    const options = { title: '保存原文件', defaultPath: path.basename(request.filename) };
    const win = getMainWindow();
    const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (picked.canceled || !picked.filePath) {
      return 'cancelled';
    }
    await downloadRemoteItem(target, request, picked.filePath);
    return 'saved';
  });

  // ---- 连接描述符（本地库 / 局域网直连） ----
  ipcMain.handle(IPC.getConnection, () => currentDescriptor());
  ipcMain.handle(IPC.connectionStateGet, () => connectionState());
  ipcMain.handle(IPC.disconnectConnection, () => disconnectCurrent());
  // ---- 局域网互联：发现/配对/连接经本机 daemon + 目标 LAN 端点；token 只在主进程 ----
  ipcMain.handle(IPC.lanGetSettings, () => lanGetSettings());
  ipcMain.handle(IPC.lanSaveSettings, (_event, body: PutLanBody) => lanSaveSettings(body));
  ipcMain.handle(IPC.lanCreateKey, (_event, { label, access_key }: LanKeyRequest) => lanCreateKey({ label, access_key }));
  ipcMain.handle(IPC.lanGetKey, (_event, id: string) => lanGetKey(id));
  ipcMain.handle(IPC.lanDeleteKey, (_event, id: string) => lanDeleteKey(id));
  ipcMain.handle(IPC.lanDiscover, () => lanDiscover());
  ipcMain.handle(IPC.lanPair, (_event, input: { peer: LanPeer }) => lanPair(input));
  ipcMain.handle(IPC.lanConnect, (_event, peerId: unknown) => {
    if (typeof peerId !== 'string' || !peerId) {
      throw new Error('无效的局域网设备');
    }
    return lanConnect(peerId);
  });
  ipcMain.handle(IPC.lanConnectWithKey, (_event, input: unknown) => {
    if (typeof input !== 'object' || input === null) {
      throw new Error('无效的连接信息');
    }
    const { url, accessKey } = input as { url?: unknown; accessKey?: unknown };
    if (typeof url !== 'string' || !url.trim() || typeof accessKey !== 'string' || !accessKey.trim()) {
      throw new Error('地址和访问密钥不能为空');
    }
    return lanConnectWithKey({ url: url.trim(), accessKey: accessKey.trim() });
  });
  ipcMain.handle(IPC.lanPeers, () => lanPeers());
  ipcMain.handle(IPC.lanSpeedTest, () => lanSpeedTest());
  ipcMain.handle(IPC.lanPairRequests, () => lanPairRequests());
  ipcMain.handle(IPC.lanClients, () => lanClients());
  ipcMain.handle(IPC.lanDecidePairRequest, (_event, requestId: unknown, body: unknown) => {
    if (typeof requestId !== 'string' || !requestId || typeof body !== 'object' || body === null) {
      throw new Error('无效的配对请求');
    }
    const { allow } = body as { allow?: unknown };
    return lanDecidePairRequest(requestId, { allow: Boolean(allow) });
  });
  ipcMain.handle(IPC.lanForget, (_event, peerId: unknown) => {
    if (typeof peerId === 'string' && peerId) {
      return lanForget(peerId);
    }
    return Promise.resolve();
  });
}

/** 库内相对路径 → 绝对路径（含越界守卫），非法路径返回 null */
function resolveLibraryPath(relPath: unknown): string | null {
  const libraryRoot = getLibraryRoot();
  if (currentDescriptor()?.kind !== 'local' || typeof relPath !== 'string' || relPath.includes('..') || !libraryRoot) {
    return null;
  }
  const abs = path.join(libraryRoot, ...relPath.split('/'));
  return path.resolve(abs).startsWith(path.resolve(libraryRoot)) ? abs : null;
}

function parseSaveFileRequest(value: unknown): SaveFileRequest {
  const request = value as Partial<SaveFileRequest> | null;
  if (
    !request ||
    typeof request.id !== 'string' ||
    !request.id ||
    typeof request.path !== 'string' ||
    !request.path ||
    typeof request.size !== 'number' ||
    !Number.isSafeInteger(request.size) ||
    request.size < 0 ||
    typeof request.filename !== 'string' ||
    !request.filename.trim() ||
    (request.unlock !== undefined && typeof request.unlock !== 'string')
  ) {
    throw new Error('无效的原文件保存请求');
  }
  return { id: request.id, path: request.path, size: request.size, filename: request.filename, unlock: request.unlock };
}

function dragIcon(preview: unknown) {
  const prefix = 'data:image/png;base64,';
  if (typeof preview === 'string' && preview.startsWith(prefix) && preview.length < 65536) {
    const data = Buffer.from(preview.slice(prefix.length), 'base64');
    if (data.length > 24 && data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && data.readUInt32BE(16) === 96 && data.readUInt32BE(20) === 96) {
      const image = nativeImage.createFromBuffer(data);
      if (!image.isEmpty()) return image;
    }
  }
  return nativeImage.createFromPath(APP_ICON).resize({ width: 32 });
}
