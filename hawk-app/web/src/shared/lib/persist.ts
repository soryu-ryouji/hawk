// localStorage 持久化收口：键名集中登记，读写统一走这里（损坏值回退 fallback、写入失败静默）。
// 键名与序列化格式保持既有约定不变——用户已有数据不失效，不做迁移层。
// 新增持久化键必须先在此登记（写明用途与格式），不得散点拼键名。

/** 键注册表（JSDoc 注明用途/格式/损坏回退策略） */
export const STORAGE_KEYS = {
  /** 侧栏/检查器栏宽 { sidebar?: number, inspector?: number }（JSON）；损坏或缺字段回退默认栏宽 */
  panelWidths: 'hawk:panelWidths',
  /** 侧栏文件夹、分类与标签的分区折叠状态 */
  sidebarCollapsed: 'hawk:sidebar-collapsed',
  /** 各素材库侧栏展开的公开目录，相对路径数组。 */
  expandedFolders: (libPath: string, peerId: string | null = null) => `hawk:expanded-folders:${JSON.stringify([peerId, libPath])}`,
  /** 每个素材库固定的快速访问条目，按添加顺序存放维度与名称或相对路径。 */
  quickAccess: (libPath: string) => `hawk:quick-access:${libPath}`,
  /** 宽屏右侧检查器是否收起（'1' 为收起） */
  inspectorHidden: 'hawk:inspector-hidden',
  /** 只记住筛选栏是否展开，不保存具体条件。 */
  filterBar: 'hawk:filter-bar',
  /** 缩略图尺寸偏好（纯数字字符串，合法范围 120–280）；越界/非数字回退 null（跟随动态默认） */
  thumbSize: 'hawk:thumbSize',
  /** 等大网格为 1，默认自适应齐行。 */
  squareGrid: 'hawk:squareGrid',
  /** 每素材库的视图记忆 ViewState（JSON），按库路径隔离；损坏/目标已删回退全部素材 */
  lastView: (libPath: string) => `hawk:lastView:${libPath}`,
  /** 预览模式隐藏关闭按钮（'1' | '0' 纯字符串，设置面板外观分区开关）；缺失/损坏回退 '0'（显示） */
  hidePreviewClose: 'hawk:hidePreviewClose',
  /** 视频循环播放（'1' 开启，'0' 关闭）；缺失/损坏按关闭处理 */
  videoLoop: 'hawk:video-loop',
  /** 已 toast 提示过的更新标识 `${channel}@${version}`（纯字符串）；同一版本只提示一次 */
  lastUpdateNotice: 'hawk:lastUpdateNotice',
} as const;

/** 读取 JSON：缺失/损坏回退 fallback（不抛出） */
export function loadJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback; // 损坏的持久化数据
  }
}

/** 写入 JSON：隐私模式等写入失败静默（仅本次会话生效） */
export function saveJSON(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 静默：仅本次会话生效
  }
}

/** 读取字符串：无记忆/读取失败返回 null */
export function loadText(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** 写入字符串：写入失败静默 */
export function saveText(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 静默：仅本次会话生效
  }
}
