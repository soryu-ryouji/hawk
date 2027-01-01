// preload：只暴露白名单通道（形状见 ipc-contract.ts 的 HawkShell），业务数据不经 IPC。
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { IPC, type HawkShell } from './ipc-contract';

/** on* 订阅通道的通用接线：注册监听并返回退订函数 */
/** contextBridge 与 ipcRenderer 之间只传纯数据，避免 Vue Proxy 触发 DataCloneError。 */
function cloneForIpc<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** on* 订阅通道的通用接线：注册监听并返回退订函数 */
function subscribe<T extends unknown[]>(channel: string, cb: (...args: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, ...args: unknown[]): void => cb(...(args as T));
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// 启动页尚未挂载时也要能关窗；已挂载后等页面撤掉受保护的画面再通知主进程。
let prepareForTray: (() => Promise<void>) | undefined;
ipcRenderer.on(IPC.winCloseToTray, async (_event, request: number) => {
  await prepareForTray?.();
  ipcRenderer.send(IPC.winReadyToHide, request);
});

let outgoingFiles = new Set<string>();
ipcRenderer.on(IPC.dragFiles, (_event, paths: string[]) => {
  outgoingFiles = new Set(paths);
});

const shell: HawkShell = {
  // 运行平台（darwin/win32/linux），前端据此区分系统称呼
  platform: process.platform,
  selectLibrary: () => ipcRenderer.invoke(IPC.selectLibrary),
  listLibraries: () => ipcRenderer.invoke(IPC.listLibraries),
  openLibrary: (path) => ipcRenderer.invoke(IPC.openLibrary, path),
  openLibraryFolder: (path) => ipcRenderer.invoke(IPC.openLibraryFolder, path),
  removeLibrary: (path) => ipcRenderer.invoke(IPC.removeLibrary, path),
  copyPath: (relPath) => ipcRenderer.invoke(IPC.copyPath, relPath),
  saveFile: (request) => ipcRenderer.invoke(IPC.saveFile, request),
  restartServer: () => ipcRenderer.invoke(IPC.restartServer),
  lanAddresses: () => ipcRenderer.invoke(IPC.lanAddresses),
  quitApp: () => ipcRenderer.invoke(IPC.quitApp),
  getAppVersion: () => ipcRenderer.invoke(IPC.appVersion),
  checkUpdate: (channel) => ipcRenderer.invoke(IPC.updateCheck, channel),
  getUpdateChannel: () => ipcRenderer.invoke(IPC.updateChannelGet),
  setUpdateChannel: (channel) => ipcRenderer.invoke(IPC.updateChannelSet, channel),
  getCloseAction: () => ipcRenderer.invoke(IPC.closeActionGet),
  setCloseAction: (action) => ipcRenderer.invoke(IPC.closeActionSet, action),
  getOpenAtLogin: () => ipcRenderer.invoke(IPC.openAtLoginGet),
  setOpenAtLogin: (enabled) => ipcRenderer.invoke(IPC.openAtLoginSet, enabled),
  downloadUpdate: () => ipcRenderer.invoke(IPC.updateDownload),
  cancelUpdate: () => ipcRenderer.invoke(IPC.updateCancel),
  installUpdate: () => ipcRenderer.invoke(IPC.updateInstall),
  remoteCache: (request) => ipcRenderer.invoke(IPC.remoteCache, cloneForIpc(request)),
  prepareDrag: (items, unlock) => ipcRenderer.invoke(IPC.prepareDrag, cloneForIpc(items), unlock),
  dragFiles: (paths, remoteToken, preview) => {
    outgoingFiles.clear();
    ipcRenderer.send(IPC.dragFiles, paths, remoteToken, preview);
  },
  isOutgoingFile: (file) => outgoingFiles.has(webUtils.getPathForFile(file)),
  showInFinder: (relPath) => ipcRenderer.invoke(IPC.showInFinder, relPath),
  openFolder: (relPath) => ipcRenderer.invoke(IPC.openFolder, relPath),
  getCacheDir: () => ipcRenderer.invoke(IPC.cacheDirGet),
  pickCacheDir: () => ipcRenderer.invoke(IPC.cacheDirPick),
  changeCacheDir: (path) => ipcRenderer.invoke(IPC.cacheDirChange, path),
  plugins: () => ipcRenderer.invoke(IPC.plugins),
  cancelPlugin: (plugin) => ipcRenderer.send(IPC.cancelPlugin, plugin),
  runPlugin: (request) => ipcRenderer.invoke(IPC.pluginRun, cloneForIpc(request)),
  changePlugin: (change) => ipcRenderer.invoke(IPC.pluginChange, cloneForIpc(change)),
  copyMcpConfig: () => ipcRenderer.invoke(IPC.mcpCopy),
  aiSearch: (query, scope) => ipcRenderer.invoke(IPC.aiSearch, query, scope),
  getApiPort: () => ipcRenderer.invoke(IPC.apiPortGet),
  setApiPort: (port) => ipcRenderer.invoke(IPC.apiPortSet, port),
  retryServerPort: (request) => ipcRenderer.invoke(IPC.serverRetryPort, request),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  minimizeWindow: () => ipcRenderer.invoke(IPC.winMinimize),
  toggleMaximizeWindow: () => ipcRenderer.invoke(IPC.winMaximizeToggle),
  closeWindow: () => ipcRenderer.invoke(IPC.winClose),
  onUpdateProgress: (cb) => subscribe(IPC.updateProgress, cb),
  onServerStarted: (cb) => subscribe(IPC.serverStarted, cb),
  getServerConn: () => ipcRenderer.invoke(IPC.serverConn),
  getServerError: () => ipcRenderer.invoke(IPC.serverErrorGet),
  onServerError: (cb) => subscribe(IPC.serverError, cb),
  onServerRestarting: (cb) => subscribe(IPC.serverRestarting, cb),
  onServerProgress: (cb) => subscribe(IPC.serverProgress, cb),
  onWindowMaximized: (cb) => subscribe(IPC.winMaximized, cb),
  onCloseToTray: (cb) => {
    prepareForTray = cb;
    return () => {
      prepareForTray = undefined;
    };
  },
  getConnection: () => ipcRenderer.invoke(IPC.getConnection),
  getConnectionState: () => ipcRenderer.invoke(IPC.connectionStateGet),
  disconnectConnection: () => ipcRenderer.invoke(IPC.disconnectConnection),
  lanGetSettings: () => ipcRenderer.invoke(IPC.lanGetSettings),
  lanSaveSettings: (body) => ipcRenderer.invoke(IPC.lanSaveSettings, cloneForIpc(body)),
  lanCreateKey: (body) => ipcRenderer.invoke(IPC.lanCreateKey, cloneForIpc(body)),
  lanGetKey: (id) => ipcRenderer.invoke(IPC.lanGetKey, id),
  lanDeleteKey: (id) => ipcRenderer.invoke(IPC.lanDeleteKey, id),
  lanDiscover: () => ipcRenderer.invoke(IPC.lanDiscover),
  lanPair: (input) => ipcRenderer.invoke(IPC.lanPair, cloneForIpc(input)),
  lanConnect: (peerId) => ipcRenderer.invoke(IPC.lanConnect, peerId),
  lanConnectWithKey: (input) => ipcRenderer.invoke(IPC.lanConnectWithKey, cloneForIpc(input)),
  lanPeers: () => ipcRenderer.invoke(IPC.lanPeers),
  lanForget: (peerId) => ipcRenderer.invoke(IPC.lanForget, peerId),
  lanSpeedTest: () => ipcRenderer.invoke(IPC.lanSpeedTest),
  lanPairRequests: () => ipcRenderer.invoke(IPC.lanPairRequests),
  lanClients: () => ipcRenderer.invoke(IPC.lanClients),
  lanDecidePairRequest: (requestId, body) => ipcRenderer.invoke(IPC.lanDecidePairRequest, requestId, cloneForIpc(body)),
  onConnectionChanged: (cb) => subscribe(IPC.connectionChanged, cb),
  onConnectionLost: (cb) => subscribe(IPC.connectionLost, cb),
  onConnectionRestored: (cb) => subscribe(IPC.connectionRestored, cb),
};

contextBridge.exposeInMainWorld('hawkShell', shell);
