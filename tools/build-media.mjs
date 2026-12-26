// node tools/build-media.mjs <hawk-media.exe 的输出路径>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const output = process.argv[2];
if (!output) throw new Error('请指定 hawk-media.exe 的输出路径');
if (process.platform !== 'win32') throw new Error('请在 Windows 上构建 hawk-media.exe');

const vswhere = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
const component = 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64';
const query = ['-utf8', '-latest', '-products', '*', '-requires', component, '-find', 'VC\\Auxiliary\\Build\\vcvars64.bat'];
const vcvars = fs.existsSync(vswhere) && execFileSync(vswhere, query, { encoding: 'utf8' }).trim();
if (!vcvars) throw new Error('请安装 Visual Studio 的 C++ 桌面开发工具和 Windows SDK');

// 中间文件留在临时目录，编译成功后只发布 exe。
const work = fs.mkdtempSync(path.join(tmpdir(), 'hawk-media-'));
try {
  const compile = 'cl /nologo /utf-8 /O1 /MT /std:c++17 /EHsc /W4 /Fe:hawk-media.exe "%HAWK_MEDIA_SOURCE%"';
  const libs = 'mfplat.lib mfreadwrite.lib mfuuid.lib ole32.lib propsys.lib';
  execFileSync('cmd.exe', ['/d', '/s', '/c', `"call "${vcvars}" >nul && ${compile} /link ${libs}"`], {
    cwd: work,
    env: {
      ...process.env,
      HAWK_MEDIA_SOURCE: fileURLToPath(new URL('media-windows.cpp', import.meta.url)),
    },
    windowsVerbatimArguments: true,
    stdio: 'inherit',
  });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.copyFileSync(path.join(work, 'hawk-media.exe'), output);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
