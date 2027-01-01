// IPC 契约：主进程 handler、preload 暴露、web 前端消费的三方对齐点（单一定义）。
// 通道名一律经 IPC 常量引用，不手写字符串；web 端 types.ts 从本文件 re-export。

import type { components } from '../../web/src/shared/api/schema';

export type VisualScope = components['schemas']['AiSearchView'];
export type VisualQuery = { text: string } | { id: string } | { image: Uint8Array };
export interface PluginCommand {
  id: string;
  title: string;
  scope: 'selection' | 'library' | 'search' | 'suggest';
}
export interface CommandRequest {
  plugin: string;
  command: string;
  ids?: string[];
  input?: string;
  view?: VisualScope;
}
export interface AnalysisOptions {
  gpu: boolean;
  semantic: boolean;
  ocr: boolean;
  regions: boolean;
}
export interface MetadataSuggestion {
  description: string;
  tags: string[];
  category: string;
  name: string;
}
export interface VisionSettings {
  endpoint: string;
  model: string;
}
export interface PluginState {
  vision?: VisionSettings & { hasKey: boolean; available?: string[] };
  analysis?: AnalysisOptions;
  models?: { id: string; name: string; mb: number; external: boolean; repository: string }[];
  model?: string;
  /** 由当前连接的库主机提供，客户端只读。 */
  remote?: boolean;
  commands?: PluginCommand[];
  version?: string;
  group: 'tools' | 'connections' | 'external';
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  status?: string;
  error?: string;
  port?: number;
  progress?: number;
  ready?: boolean;
}
export type PluginChange =
  | { op: 'vision'; settings: VisionSettings; key?: string }
  | { op: 'visionModels'; endpoint: string; key?: string }
  | { op: 'analysis'; key: keyof AnalysisOptions; enabled: boolean }
  | { op: 'addModel'; source: string }
  | { op: 'selectModel'; id: string }
  | { op: 'removeModel'; id: string }
  | { op: 'install'; source: string }
  | { op: 'remove'; id: string }
  | { op: 'toggle'; id: string; enabled: boolean };
export interface PluginSnapshot {
  list: PluginState[];
}

/** IPC 通道名（invoke/handle 与 send/on 的全集） */
export const IPC = {
  // ---- 渲染进程 → 主进程（ipcRenderer.invoke / ipcMain.handle） ----
  selectLibrary: 'hawk:select-library',
  listLibraries: 'hawk:list-libraries',
  openLibrary: 'hawk:open-library',
  openLibraryFolder: 'hawk:open-library-folder',
  removeLibrary: 'hawk:remove-library',
  copyPath: 'hawk:copy-path',
  saveFile: 'hawk:save-file',
  lanAddresses: 'hawk:lan-addresses',
  quitApp: 'hawk:quit-app',
  restartServer: 'hawk:restart-server',
  appVersion: 'hawk:app-version',
  updateChannelGet: 'hawk:update-channel-get',
  updateChannelSet: 'hawk:update-channel-set',
  plugins: 'hawk:plugins',
  pluginChange: 'hawk:plugin-change',
  pluginRun: 'hawk:plugin-run',
  cancelPlugin: 'hawk:cancel-plugin',
  mcpCopy: 'hawk:mcp-copy',
  aiSearch: 'hawk:ai-search',
  closeActionGet: 'hawk:close-action-get',
  closeActionSet: 'hawk:close-action-set',
  openAtLoginGet: 'hawk:open-at-login-get',
  openAtLoginSet: 'hawk:open-at-login-set',
  updateCheck: 'hawk:update-check',
  updateDownload: 'hawk:update-download',
  updateCancel: 'hawk:update-cancel',
  updateInstall: 'hawk:update-install',
  remoteCache: 'hawk:remote-cache',
  prepareDrag: 'hawk:prepare-drag',
  dragFiles: 'hawk:drag-files',
  showInFinder: 'hawk:show-in-finder',
  openFolder: 'hawk:open-folder',
  cacheDirGet: 'hawk:cache-dir-get',
  cacheDirPick: 'hawk:cache-dir-pick',
  cacheDirChange: 'hawk:cache-dir-change',
  apiPortGet: 'hawk:api-port-get',
  apiPortSet: 'hawk:api-port-set',
  serverRetryPort: 'hawk:server-retry-port',
  winMinimize: 'hawk:win-minimize',
  winMaximizeToggle: 'hawk:win-maximize-toggle',
  winClose: 'hawk:win-close',
  winReadyToHide: 'hawk:win-ready-to-hide',
  getConnection: 'hawk:get-connection',
  connectionStateGet: 'hawk:connection-state-get',
  disconnectConnection: 'hawk:disconnect-connection',
  lanDiscover: 'hawk:lan-discover',
  lanPair: 'hawk:lan-pair',
  lanConnect: 'hawk:lan-connect',
  lanConnectWithKey: 'hawk:lan-connect-with-key',
  lanPeers: 'hawk:lan-peers',
  lanForget: 'hawk:lan-forget',
  lanSpeedTest: 'hawk:lan-speed-test',
  lanPairRequests: 'hawk:lan-pair-requests',
  lanClients: 'hawk:lan-clients',
  lanGetSettings: 'hawk:lan-get-settings',
  lanSaveSettings: 'hawk:lan-save-settings',
  lanCreateKey: 'hawk:lan-create-key',
  lanGetKey: 'hawk:lan-get-key',
  lanDeleteKey: 'hawk:lan-delete-key',
  lanDecidePairRequest: 'hawk:lan-decide-pair-request',
  // ---- 主进程 → 渲染进程（webContents.send / ipcRenderer.on） ----
  winMaximized: 'hawk:win-maximized',
  winCloseToTray: 'hawk:win-close-to-tray',
  serverProgress: 'hawk:server-progress',
  serverRestarting: 'hawk:server-restarting',
  serverStarted: 'hawk:server-started',
  serverConn: 'hawk:server-conn',
  serverErrorGet: 'hawk:server-error-get',
  serverError: 'hawk:server-error',
  updateProgress: 'hawk:update-progress',
  connectionChanged: 'hawk:connection-changed',
  connectionLost: 'hawk:connection-lost',
  connectionRestored: 'hawk:connection-restored',
} as const;

/** 素材库历史条目（主进程记录，最近使用在前） */
export interface LibraryHistoryItem {
  path: string;
  /** 目录名（basename） */
  name: string;
  /** 目录仍存在；已删除的历史项展示但不可选 */
  exists: boolean;
}

/** 更新通道（偏好枚举，config.toml 持久化）：stable=正式版（semver 比对）/
 *  nightly=滚动版（构建 sha 比对）/ off=不检查更新 */
export type UpdateChannel = 'stable' | 'nightly' | 'off';

/** 关窗行为（偏好枚举，config.toml 持久化）：exit=关窗直接退出（默认）/
 *  tray=关窗隐藏到托盘驻留后台 */
export type CloseAction = 'exit' | 'tray';

/** 可发起检查的通道（偏好的子集：off 只是不检查，不是可查询的 Release 线） */
export type CheckableChannel = Exclude<UpdateChannel, 'off'>;

/** 应用更新信息（主进程查询 GitHub Releases 的结果） */
export interface UpdateInfo {
  channel: CheckableChannel;
  /** stable：版本号（无 v 前缀）；nightly：目标 commit 短 sha */
  version: string;
  /** Release 说明（nightly 为触发提交信息） */
  notes: string;
  /** Release 页面链接 */
  url: string;
  assetName: string;
  /** 更新包字节数（未知为 0） */
  size: number;
  /** 安装包已在本地且 sha256 校验通过（磁盘缓存命中）：可跳过下载直接安装 */
  downloaded: boolean;
}

/** 用户取消下载的哨兵错误消息（渲染层识别后静默回 available，不进 error 态；
 *  哨兵惯例同 useStartup 的 'UNAUTHORIZED'） */
export const UPDATE_CANCELLED = 'UPDATE_CANCELLED';

/** 更新包下载进度事件 */
export type UpdateProgress = { phase: 'downloading'; received: number; total: number } | { phase: 'verifying' } | { phase: 'ready' };

/** server 就绪事件负载（冷启动/换库/应用设置重启都会到达，restart 会换端口） */
export interface ServerConn {
  address: string;
  admin_token: string;
}

export interface RemoteFile {
  id: string;
  path: string;
  size: number;
}

export interface SaveFileRequest extends RemoteFile {
  filename: string;
  /** 当前条目位置需要的临时解锁票据；长期 AccessKey 不经渲染进程传入。 */
  unlock?: string;
}

/** 端口被占用的错误码（daemon 退出码 4 / stderr PORT_IN_USE，见 hawk-daemon/src/bootstrap.rs） */
export const PORT_IN_USE = 'PORT_IN_USE';

/** server 启动/运行失败负载：code=PORT_IN_USE 时启动屏显示端口冲突处理（自动换端口/手输端口） */
export interface ServerFailure {
  message: string;
  code?: typeof PORT_IN_USE;
  /** 绑定失败的端口（code=PORT_IN_USE 时存在） */
  port?: number;
}

/** 本地 API 端口信息（设置面板展示当前值 + 候选段提示） */
export interface ApiPortInfo {
  port: number;
  /** 自动选择可用的候选段（跨仓库契约，见 app-config.ts 的 API_PORT_RANGE） */
  range: readonly [number, number];
}

/** 连接形态：local=本机库；lan=局域网直连的另一台 hawk-app */
export type ConnectionKind = 'local' | 'lan';

/** 局域网连接断开/恢复通知（仅展示字段；token 仍只在主进程）。 */
export interface ConnectionNotice {
  label: string;
  peer_id?: string;
}

/** 连接健康状态：reconnecting=true 时保留目标并每 10s 探测，不回切本地库。 */
export interface ConnectionState {
  reconnecting: boolean;
  label: string | null;
}

/** 连接描述符：前端唯一面对的连接语义（api_base + credential + 展示名）。 */
export interface RemoteCacheRequest {
  action: 'status' | 'clear' | 'configure' | 'choose' | 'pin' | 'unpin';
  id?: string;
  path?: string;
  limitGB?: number;
  enabled?: boolean;
}
export interface ConnectionDescriptor {
  api_base: string;
  credential: string;
  /** 「我的库」| 局域网设备名（库名） */
  label: string;
  /** 非本机连接（lan） */
  remote: boolean;
  kind: ConnectionKind;
  /** 当前浏览的局域网设备 id（kind=lan 时存在） */
  peer_id?: string;
}

/** 局域网发现结果：只含展示信息与配对入口，不含访问 token */
export interface LanPeer {
  id: string;
  /** 设备主机名 */
  name: string;
  library_name: string;
  /** http://<局域网 IP>:<peer_port> */
  url: string;
  requires_pairing: boolean;
  target_library_id: string;
}

/** 目标端待确认的自动配对请求（仅展示字段，无访问凭证） */
export type LanPairRequest = components['schemas']['LanPairRequestDto'];

/** 当前活跃的局域网直连设备（目标端展示用；不含 token） */
export interface LanClient {
  key_id: string;
  label: string;
  last_seen_ms: number;
  online: boolean;
  peer_id?: string | null;
  library_name?: string | null;
  url?: string | null;
}

// 本机 LAN 设置只返回密钥元数据。创建或按 ID 查看时才传递单把明文。
export type LanAccessKey = components['schemas']['LanAccessKeyDto'];
export type LanSettings = components['schemas']['LanSettingsDto'];
export type PutLanBody = components['schemas']['PutLanBody'];
export type LanKeyRequest = components['schemas']['LanDeviceKeyCreateBody'];

/** 已配对并保存在本机的局域网设备（token 只在主进程配置中，不送往渲染层） */
export interface LanPeerProfile {
  id: string;
  name: string;
  library_name: string;
  url: string;
  /** 最近成功连接时间（Unix ms；仅展示排序用） */
  last_connected_at_ms: number;
}

/** server 索引进度事件负载（total=0 表示不定态） */
export interface ServerProgress {
  phase: string;
  processed: number;
  total: number;
}

/** Electron preload 注入的白名单通道（window.hawkShell；浏览器纯前端调试时不存在） */
export interface HawkShell {
  platform: string;
  /** 更换素材库：弹目录选择框并拉起新 server；就绪经 onServerStarted 通知 */
  selectLibrary(): Promise<boolean>;
  /** 本机打开过的素材库历史与当前库路径 */
  listLibraries(): Promise<{ current: string | null; libraries: LibraryHistoryItem[] }>;
  /** 打开历史素材库（仅限历史记录内的路径） */
  openLibrary(path: string): Promise<boolean>;
  /** 在系统文件管理器中打开素材库目录（仅限历史记录内的路径） */
  openLibraryFolder(path: string): Promise<void>;
  /** 从历史记录移除一条素材库（不动目录本身），返回移除后的列表 */
  removeLibrary(path: string): Promise<{ current: string | null; libraries: LibraryHistoryItem[] }>;
  /** 复制库内文件的绝对路径到剪贴板 */
  copyPath(relPath: string): Promise<void>;
  /** 远程素材流式另存为本机原文件；用户取消系统对话框时返回 cancelled。 */
  saveFile(request: SaveFileRequest): Promise<'saved' | 'cancelled'>;
  /** 重启当前 server（存储方案迁移等需要进程级重启的设置变更；主进程切启动屏并重建连接）。
   *  本地库重启同库，远程查看模式重启无库 daemon */
  restartServer(): Promise<void>;
  /** 本地 API 端口当前值与候选段（设置面板「网络 → 本地服务」） */
  plugins(): Promise<PluginSnapshot>;
  runPlugin(request: CommandRequest): Promise<unknown>;
  cancelPlugin(plugin: string): void;
  changePlugin(change: PluginChange): Promise<PluginSnapshot>;
  copyMcpConfig(): Promise<void>;
  aiSearch(query: VisualQuery, scope?: VisualScope): Promise<string[]>;
  getApiPort(): Promise<ApiPortInfo>;
  /** 写入本地 API 端口配置（不重启；前端随后调 restartServer 生效）。返回错误文案或 null */
  setApiPort(port: number): Promise<string | null>;
  /** 端口冲突时重试：auto=在候选段内自动挑空闲端口，port=用户手输的端口（任意 1024–65535）。
   *  写入配置后按当前模式重启 daemon。返回错误文案或 null */
  retryServerPort(request: { mode: 'auto' } | { port: number }): Promise<string | null>;
  /** 本机局域网 IPv4 地址列表（设置面板展示用） */
  lanAddresses(): Promise<string[]>;
  remoteCache(request: RemoteCacheRequest): Promise<{ bytes: number; enabled: boolean; limitGB: number; directory: string; pinned?: boolean }>;
  prepareDrag(items: RemoteFile[], unlock?: string): Promise<string | null>;
  dragFiles(paths: string[], remoteToken?: string, preview?: string): void;
  isOutgoingFile(file: File): boolean;
  /** 在系统文件管理器中显示库内文件（相对路径） */
  showInFinder(relPath: string): Promise<void>;
  /** 在系统文件管理器中打开库内文件夹本身（区别 showInFinder 的「定位到父级并选中」） */
  openFolder(relPath: string): Promise<void>;
  /** 当前缓存父目录（isDefault=true 表示系统默认路径） */
  getCacheDir(): Promise<{ current: string; isDefault: boolean }>;
  /** 弹目录选择框选新缓存父目录（取消返回 null） */
  pickCacheDir(): Promise<string | null>;
  /** 迁移缓存父目录（整体搬迁：先复制后删除；server 重启，就绪经 onServerStarted）。返回错误文案或 null */
  changeCacheDir(path: string): Promise<string | null>;
  /** 拖拽导入时取文件绝对路径（Electron webUtils） */
  getPathForFile(file: File): string;
  minimizeWindow(): Promise<void>;
  /** 最大化/还原切换，返回切换后的最大化状态 */
  toggleMaximizeWindow(): Promise<boolean>;
  closeWindow(): Promise<void>;
  /** 真正退出应用（启动错误屏用；区别于 closeWindow 的隐藏到托盘） */
  quitApp(): Promise<void>;
  /** 当前应用版本与构建 sha（sha='dev' 表示无构建标识，如开发态） */
  getAppVersion(): Promise<{ version: string; sha: string }>;
  /** 检查更新（stable=latest 正式版比 semver；nightly=滚动预发布比构建 sha）；无更新返回 null */
  checkUpdate(channel: CheckableChannel): Promise<UpdateInfo | null>;
  /** 当前更新通道偏好（主进程 config.toml 持久化；未设置回退默认值） */
  getUpdateChannel(): Promise<UpdateChannel>;
  /** 保存更新通道偏好（config.toml） */
  setUpdateChannel(channel: UpdateChannel): Promise<void>;
  /** 当前关窗行为偏好（主进程 config.toml 持久化；未设置回退默认值 exit） */
  getCloseAction(): Promise<CloseAction>;
  /** 保存关窗行为偏好（config.toml；即改即生效，无需重启） */
  setCloseAction(action: CloseAction): Promise<void>;
  /** 当前系统用户的开机自启动状态，开发态返回 null */
  getOpenAtLogin(): Promise<boolean | null>;
  /** 修改系统登录项并回读确认，未生效时拒绝 */
  setOpenAtLogin(enabled: boolean): Promise<void>;
  /** 下载并校验上次检查到的更新（进度经 onUpdateProgress 推送；已就绪时幂等） */
  downloadUpdate(): Promise<void>;
  /** 取消进行中的下载（清半成品；无下载在跑时为空操作） */
  cancelUpdate(): Promise<void>;
  /** 重启并安装已下载的更新（成功后应用退出，不再返回） */
  installUpdate(): Promise<void>;
  /** 订阅更新包下载进度，返回退订函数 */
  onUpdateProgress(cb: (p: UpdateProgress) => void): () => void;
  /** 订阅 server 就绪（携带新地址与 token，需重配 API 并重启数据），返回退订函数。
   *  事件只发一次：页面（重）加载晚于就绪时会丢失，须与 getServerConn 拉取配合 */
  onServerStarted(cb: (conn: ServerConn) => void): () => void;
  /** 拉取当前已就绪的 server 连接（未就绪返回 null）：页面加载晚于 server 就绪的竞态兜底 */
  getServerConn(): Promise<ServerConn | null>;
  /** 拉取最近一次启动/运行失败（未失败返回 null）：daemon 端口占用在页面订阅 IPC 之前就退出，
   *  推送会丢事件，挂载时必须拉一次兜底 */
  getServerError(): Promise<ServerFailure | null>;
  /** 订阅 server 启动/运行失败（code=PORT_IN_USE 时带端口冲突信息），返回退订函数 */
  onServerError(cb: (error: ServerFailure) => void): () => void;
  /** 订阅 server 即将重启（旧 server 已停，应立即切启动屏），返回退订函数 */
  onServerRestarting(cb: () => void): () => void;
  /** 订阅 server 扫描进度（应用内启动屏用），返回退订函数 */
  onServerProgress(cb: (progress: ServerProgress) => void): () => void;
  /** 订阅最大化状态变化（含 Aero Snap 等系统途径），返回退订函数 */
  onWindowMaximized(cb: (maximized: boolean) => void): () => void;
  /** 关窗到托盘前清理敏感内容，处理完成后才隐藏窗口。普通最小化不触发。 */
  onCloseToTray(cb: () => Promise<void>): () => void;
  /** 当前活动连接描述符（本地库 / 局域网直连）；server 未就绪返回 null */
  getConnection(): Promise<ConnectionDescriptor | null>;
  /** 当前局域网连接是否处于恢复等待（页面加载晚于断线/恢复事件的兜底） */
  getConnectionState(): Promise<ConnectionState>;
  /** 断开当前局域网连接并回切本地库（幂等） */
  disconnectConnection(): Promise<ConnectionDescriptor | null>;
  /** 读取本机 LAN 配置；主进程始终使用 Loopback admin，不受当前浏览连接影响 */
  lanGetSettings(): Promise<LanSettings>;
  lanSaveSettings(body: PutLanBody): Promise<LanSettings>;
  lanCreateKey(body: LanKeyRequest): Promise<LanAccessKey>;
  lanGetKey(id: string): Promise<LanAccessKey>;
  lanDeleteKey(id: string): Promise<void>;
  /** 探测同网段可配对的 hawk 设备（经本机 daemon 的 UDP 发现） */
  lanDiscover(): Promise<{ peers: LanPeer[] }>;
  /** 向目标设备发起自动配对请求，等待目标端用户确认后保存连接并切换 */
  lanPair(input: { peer: LanPeer }): Promise<ConnectionDescriptor>;
  /** 连接已保存的局域网设备（刷新目标 app/info 后切换连接） */
  lanConnect(peerId: string): Promise<ConnectionDescriptor>;
  /** 用目标地址 + 目标端预创建的设备访问密钥直接连接；若已有同设备记录会覆盖密钥后重连 */
  lanConnectWithKey(input: { url: string; accessKey: string }): Promise<ConnectionDescriptor>;
  /** 已保存的局域网设备列表（不含 token） */
  lanPeers(): Promise<{ peers: LanPeerProfile[] }>;
  /** 忘记已保存的局域网设备 */
  lanForget(peerId: string): Promise<void>;
  /** 测试当前局域网连接延迟（连续请求目标 app/info，返回中位数毫秒） */
  lanSpeedTest(): Promise<{ latency_ms: number }>;
  /** 本机 daemon 上待确认的自动配对请求（主进程始终连本地 daemon，不受当前浏览目标影响） */
  lanPairRequests(): Promise<{ requests: LanPairRequest[] }>;
  /** 本机 daemon 当前活跃的局域网直连设备（目标端展示） */
  lanClients(): Promise<{ clients: LanClient[] }>;
  /** 允许/拒绝自动配对请求 */
  lanDecidePairRequest(requestId: string, body: { allow: boolean }): Promise<{ status: string }>;
  /** 订阅连接变更（显式切换本地/局域网时推送），返回退订函数。
   *  事件与拉取双通道去重同 onServerStarted 惯例：页面晚加载时经 getConnection 拉取兜底 */
  onConnectionChanged(cb: (conn: ConnectionDescriptor) => void): () => void;
  /** 订阅局域网连接断开（保留目标，进入恢复等待），返回退订函数 */
  onConnectionLost(cb: (notice: ConnectionNotice) => void): () => void;
  /** 订阅局域网连接恢复（重新加载目标库），返回退订函数 */
  onConnectionRestored(cb: (notice: ConnectionNotice) => void): () => void;
}
