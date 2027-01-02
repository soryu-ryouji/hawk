// hawk-app Electron 主进程入口：单实例、生命周期、模块装配。
// 业务数据一律走 REST，不经 IPC（见 docs/architecture.md、docs/frontend/hawk-app.md）。
// 模块划分：window（窗口/托盘）、server（hawk-daemon 进程管理）、app-config（用户配置）、
// updater（应用更新）、lan（局域网地址）、ipc（白名单通道）。
import { app, dialog, protocol } from 'electron';
import { mediaResponse } from './remote-cache';
import fs from 'node:fs';
import path from 'node:path';
import { createTray, createWindow, loadMainPage, setQuitting, showMainWindow } from './window';
import { openLibraryAt, stopServer, stopServerAndWait } from './server';
import { readConfig } from './app-config';
import { registerPlugins } from './plugins';
import { registerIpc } from './ipc';
import { registerUpdaterIpc } from './updater';
import { integrationTarget, restoreLanSession } from './connections';

// Electron 会话数据（localStorage/缓存等）走平台默认位置：appData 父目录 + 固定 hawk-app 子目录。
// 不依赖运行时应用名的默认解析：打包版 productName=hawk 在 Linux 会把默认 userData 解析为
// ~/.config/hawk，与应用自有配置目录（paths.ts 的 CONFIG_DIR）相撞，Chromium 数据会混进去
app.setPath('userData', path.join(app.getPath('appData'), 'hawk-app'));

let quitting = false;

// 单实例：托盘驻留期间再次启动（双击图标/快捷方式）应唤起已有窗口，而不是拉起第二个实例
// （第二个实例会拉起第二套 hawk-daemon 进程争用同一素材库，引发索引与文件监听竞争）
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'hawk-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);
app.whenReady().then(async () => {
  protocol.handle('hawk-media', (request) => {
    const target = integrationTarget();
    if (!target?.remote) return new Response(null, { status: 403 });
    return mediaResponse(target, request);
  });
  registerIpc();
  registerUpdaterIpc();
  createWindow();
  createTray();

  await registerPlugins();
  if (quitting) return;

  const config = readConfig();
  const libPath = config.libraryPath;
  if (!libPath || !fs.existsSync(libPath)) {
    loadMainPage(); // 素材库未配置或已失效：先进设备选择页
    // 局域网直连不依赖本地 daemon；在线时 connection-changed 会直接带前端进入上次目标。
    void restoreLanSession();
    return;
  }

  // 端口/token 先生成、页面立即加载并显示应用内启动屏，server 后台拉起——
  // 窗口内容单页生命周期，无 loading→主界面二次导航，杜绝切换白屏
  try {
    const server = await openLibraryAt(libPath);
    if (!quitting) loadMainPage({ address: server.address, admin_token: server.admin_token });
  } catch (error) {
    if (quitting) return;
    dialog.showErrorBox('hawk-daemon 启动失败', String(error));
    app.quit();
  }
});

// 所有关窗已销毁：exit 模式（默认）用户关窗走到这里直接退出应用；tray 模式窗口只是隐藏，
// 仅真正退出（托盘菜单「退出」/Cmd+Q）时触发。不监听的话 Electron 默认关窗即退出，两者语义都不成立
app.on('window-all-closed', () => {
  app.quit();
});
// 真正退出（托盘菜单「退出」、macOS Cmd+Q）：放行 close 拦截，由 will-quit 回收 server
app.on('before-quit', setQuitting);
// macOS：关窗（隐藏到托盘）后点击 Dock 图标重新打开
app.on('activate', showMainWindow);
// will-quit 不等待异步监听器。退出时保留单实例锁，等旧 daemon 释放资源再放行。
app.on('will-quit', function waitForDaemon(event) {
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void stopServerAndWait()
    .catch((error) => {
      console.error('退出时未能正常停止 hawk-daemon', error);
      stopServer();
    })
    .finally(() => {
      app.off('will-quit', waitForDaemon);
      app.quit();
    });
});
