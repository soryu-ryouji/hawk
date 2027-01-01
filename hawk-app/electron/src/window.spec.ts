import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { HawkShell } from './ipc-contract';

const env = vi.hoisted(() => ({ action: 'tray', shell: null as HawkShell | null }));
const main = new EventEmitter();
const renderer = new EventEmitter();
const win = Object.assign(new EventEmitter(), {
  hide: vi.fn(),
  show: vi.fn(),
  focus: vi.fn(),
  isMinimized: () => false,
  webContents: {
    ipc: main,
    send: (channel: string, ...args: unknown[]) => renderer.emit(channel, {}, ...args),
    isCrashed: () => false,
    setWindowOpenHandler: vi.fn(),
  },
});
vi.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: class {
    constructor() {
      return win;
    }
  },
  contextBridge: {
    exposeInMainWorld: (_name: string, shell: HawkShell) => {
      env.shell = shell;
    },
  },
  ipcRenderer: Object.assign(renderer, { send: (channel: string, ...args: unknown[]) => main.emit(channel, {}, ...args) }),
}));
vi.mock('./app-config', () => ({ getCloseAction: () => env.action }));
vi.mock('./paths', () => ({ APP_DIR: '.', APP_ICON: '', ELECTRON_DIR: '.' }));

it('关到托盘先通过 preload 等待页面重新锁定，最小化和退出不拦截', async () => {
  await import('./preload');
  const { createWindow, getMainWindow, showMainWindow, setQuitting } = await import('./window');
  createWindow();
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const prepare = vi.fn(() => ready);
  const unsubscribe = env.shell!.onCloseToTray(prepare);
  const preventDefault = vi.fn();
  win.emit('minimize');
  expect(prepare).not.toHaveBeenCalled();
  win.emit('close', { preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(prepare).toHaveBeenCalledOnce();
  expect(win.hide).not.toHaveBeenCalled();
  finish();
  await ready;
  expect(win.hide).toHaveBeenCalledOnce();
  showMainWindow();
  let done!: () => void;
  const again = new Promise<void>((resolve) => {
    done = resolve;
  });
  prepare.mockReturnValueOnce(again);
  win.emit('close', { preventDefault });
  showMainWindow();
  done();
  await again;
  expect(win.hide).toHaveBeenCalledTimes(1);
  unsubscribe();
  env.action = 'exit';
  win.emit('close', { preventDefault });
  env.action = 'tray';
  setQuitting();
  win.emit('close', { preventDefault });
  expect(preventDefault).toHaveBeenCalledTimes(2);
  win.emit('closed');
  expect(getMainWindow()).toBeNull();
});
