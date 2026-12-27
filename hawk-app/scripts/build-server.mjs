// 发布当前平台的 hawk-daemon（Go）与视频工具到 resources/hawk-daemon/（electron-builder 的 extraResources 来源）。
// 用法：node scripts/build-server.mjs [RID]   例：node scripts/build-server.mjs osx-arm64
// RID：win-x64 / osx-arm64 / osx-x64 / linux-x64；内部映射到 GOOS/GOARCH。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const daemonDir = path.join(root, '..', 'hawk-daemon');

const RIDS = {
  'win32-x64': { goos: 'windows', goarch: 'amd64', rid: 'win-x64' },
  'darwin-arm64': { goos: 'darwin', goarch: 'arm64', rid: 'osx-arm64' },
  'darwin-x64': { goos: 'darwin', goarch: 'amd64', rid: 'osx-x64' },
  'linux-x64': { goos: 'linux', goarch: 'amd64', rid: 'linux-x64' },
};

const ALIASES = {
  'win-x64': { goos: 'windows', goarch: 'amd64' },
  'osx-arm64': { goos: 'darwin', goarch: 'arm64' },
  'osx-x64': { goos: 'darwin', goarch: 'amd64' },
  'linux-x64': { goos: 'linux', goarch: 'amd64' },
};

const arg = process.argv[2] ?? RIDS[`${process.platform}-${process.arch}`]?.rid;
const target = ALIASES[arg] ?? RIDS[`${process.platform}-${process.arch}`];
if (!target) {
  console.error(`未知平台 ${process.platform}-${process.arch}，请显式传入 RID`);
  process.exit(1);
}
if ((target.goos === 'windows' && process.platform !== 'win32') || (target.goos === 'darwin' && process.platform !== 'darwin')) {
  throw new Error(`${target.goos} 原生视频助手需要在对应系统上构建`);
}

const ext = target.goos === 'windows' ? '.exe' : '';
const out = path.join(root, 'resources', 'hawk-daemon');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const built = path.join(out, `hawk-daemon${ext}`);

execFileSync('go', ['build', '-trimpath', '-ldflags', '-s -w', '-o', built, '.'], {
  cwd: daemonDir,
  stdio: 'inherit',
  env: { ...process.env, CGO_ENABLED: '0', GOOS: target.goos, GOARCH: target.goarch },
});

if (target.goos === 'windows' || target.goos === 'darwin') {
  const script = path.join(root, '..', 'tools', 'build-media.mjs');
  const helper = target.goos === 'windows' ? 'hawk-media.exe' : 'hawk-media';
  execFileSync(process.execPath, [script, path.join(out, helper), target.goarch], { stdio: 'inherit' });
}
console.log(`已发布 ${target.goos}/${target.goarch} 服务${target.goos === 'linux' ? '' : '和视频工具'} → resources/hawk-daemon`);
