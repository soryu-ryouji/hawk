import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

const WINDOWS_ITEM = 'hawk-app';

function linuxEntryPath(): string {
  return path.join(app.getPath('appData'), 'autostart', 'com.hawk.app.desktop');
}

function linuxExec(): string {
  // AppImage 内部的 process.execPath 位于本次运行的临时挂载点。
  const exe = process.env.APPIMAGE || process.execPath;
  if (!path.posix.isAbsolute(exe) || /[\r\n=]/.test(exe)) throw new Error('程序路径不适用于 Linux 自启动项');
  // 先按 Exec 的双引号规则转义，再按 desktop 字符串规则转义反斜杠。
  const escaped = exe
    .replace(/["`$\\]/g, '\\$&')
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '%%');
  return `Exec="${escaped}"`;
}

function readLinuxEntry(): boolean {
  let entry: string;
  try {
    entry = fs.readFileSync(linuxEntryPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  return entry.split(/\r?\n/).includes(linuxExec()) && !/^(Hidden=true|X-GNOME-Autostart-enabled=false)\s*$/m.test(entry);
}

function writeLinuxEntry(enabled: boolean): void {
  const file = linuxEntryPath();
  if (!enabled) {
    fs.rmSync(file, { force: true });
    return;
  }
  const entry = `[Desktop Entry]\nType=Application\nName=hawk\n${linuxExec()}\nIcon=hawk\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, entry, { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** 每次打开设置都查系统，避免覆盖用户在系统设置中做的更改。开发态不能注册 Electron 本身。 */
export function getOpenAtLogin(): boolean | null {
  if (!app.isPackaged) return null;
  if (process.platform === 'linux') return readLinuxEntry();
  const settings = app.getLoginItemSettings();
  if (process.platform === 'win32') {
    // launchItems 已按当前可执行文件路径筛选。只认本用户的 hawk-app 项，并考虑任务管理器中的禁用状态。
    return settings.launchItems.some((item) => item.scope === 'user' && item.name === WINDOWS_ITEM && item.enabled);
  }
  return settings.openAtLogin;
}

export function setOpenAtLogin(enabled: unknown): void {
  if (typeof enabled !== 'boolean') throw new Error('无效的开机自启动设置');
  if (!app.isPackaged) throw new Error('请使用打包版 hawk 设置开机自启动');
  if (process.platform === 'linux') {
    writeLinuxEntry(enabled);
  } else if (process.platform === 'win32') {
    // Windows Run 的 260 字符上限包括带空格路径两端的引号。
    const length = process.execPath.length + (/\s/.test(process.execPath) ? 2 : 0);
    if (enabled && length > 260) throw new Error('程序路径过长，请将 hawk 移到较短的路径。');
    app.setLoginItemSettings({ openAtLogin: enabled, name: WINDOWS_ITEM });
  } else {
    app.setLoginItemSettings({ openAtLogin: enabled });
  }
  // 系统拒绝修改时 Electron 不一定会抛错。
  if (getOpenAtLogin() !== enabled) {
    if (process.platform === 'darwin' && enabled) throw new Error('请在 macOS「系统设置 → 通用 → 登录项」中允许 hawk 登录时打开');
    throw new Error('开机自启动设置未生效，请检查系统启动项');
  }
}
