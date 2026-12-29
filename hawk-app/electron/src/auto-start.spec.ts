import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { getOpenAtLogin, setOpenAtLogin } from './auto-start';

const app = vi.hoisted(() => ({
  isPackaged: true,
  getPath: vi.fn(),
  getLoginItemSettings: vi.fn(),
  setLoginItemSettings: vi.fn(),
}));
vi.mock('electron', () => ({ app }));

function platform(value: NodeJS.Platform, execPath = process.execPath) {
  vi.stubGlobal('process', Object.create(process, { platform: { value }, execPath: { value: execPath } }));
}

afterEach(() => {
  app.isPackaged = true;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('拒绝非布尔参数和开发态注册，不修改用户登录项', () => {
  expect(() => setOpenAtLogin('false')).toThrow('无效');
  app.isPackaged = false;
  expect(getOpenAtLogin()).toBeNull();
  expect(() => setOpenAtLogin(true)).toThrow('打包版');
  expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  expect(app.getPath).not.toHaveBeenCalled();
});

it('Windows 只识别当前用户的 hawk-app 启动项，尊重系统禁用，写后确认状态', () => {
  platform('win32');
  const item = { name: 'hawk-app', scope: 'user', enabled: false };
  app.getLoginItemSettings.mockReturnValue({
    openAtLogin: true,
    launchItems: [item, { ...item, name: 'hawk-win', enabled: true }, { ...item, scope: 'machine', enabled: true }],
  });
  expect(getOpenAtLogin()).toBe(false);
  expect(() => setOpenAtLogin(true)).toThrow('未生效');
  app.setLoginItemSettings.mockImplementation(({ openAtLogin }) => {
    item.enabled = openAtLogin;
  });
  setOpenAtLogin(true);
  expect(app.setLoginItemSettings).toHaveBeenLastCalledWith({ openAtLogin: true, name: 'hawk-app' });
  expect(getOpenAtLogin()).toBe(true);
  setOpenAtLogin(false);
  expect(getOpenAtLogin()).toBe(false);
});

it('macOS 等待批准时提示用户检查系统登录项', () => {
  platform('darwin');
  app.getLoginItemSettings.mockReturnValue({ openAtLogin: false, status: 'requires-approval' });
  expect(() => setOpenAtLogin(true)).toThrow('登录项');
  app.getLoginItemSettings.mockReturnValue({ openAtLogin: true, status: 'enabled' });
  expect(getOpenAtLogin()).toBe(true);
});

it('Windows 登录命令过长时提示移动程序，不写入无效的启动项', () => {
  platform('win32', 'C:\\My Apps\\' + 'a'.repeat(240) + '\\hawk.exe');
  expect(() => setOpenAtLogin(true)).toThrow('程序路径过长');
  expect(app.setLoginItemSettings).not.toHaveBeenCalled();
});

it('Linux 写入实际 AppImage 路径，识别外部禁用，关闭后移除启动项', () => {
  using temp = fs.mkdtempDisposableSync(path.join(tmpdir(), 'hawk-autostart-'));
  platform('linux');
  app.getPath.mockReturnValue(temp.path);
  vi.stubEnv('APPIMAGE', '/home/user/应用 $100%/hawk.AppImage');
  const file = path.join(temp.path, 'autostart', 'com.hawk.app.desktop');
  expect(getOpenAtLogin()).toBe(false);
  setOpenAtLogin(true);
  expect(app.getPath).toHaveBeenCalledWith('appData');
  expect(fs.readFileSync(file, 'utf8')).toContain('Exec="/home/user/应用 \\\\$100%%/hawk.AppImage"');
  expect(getOpenAtLogin()).toBe(true);
  fs.appendFileSync(file, 'Hidden=true\n');
  expect(getOpenAtLogin()).toBe(false);
  setOpenAtLogin(true);
  setOpenAtLogin(false);
  expect(fs.existsSync(file)).toBe(false);
  vi.stubEnv('APPIMAGE', '/home/user/hawk\nExec=other');
  expect(() => setOpenAtLogin(true)).toThrow('路径');
  expect(fs.existsSync(file)).toBe(false);
});
