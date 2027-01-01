// extraResources 平台隔离回归验证：npm run test:resources
// 直接调用 electron-builder 的配置解析（getFileMatchers，即打包时决定复制哪些文件的真实代码路径），
// 三个平台都包含 daemon 和示例插件；仅 Windows 带 update.ps1。
// 背景：平台级 extraResources 与顶层是追加合并非覆盖，靠「update.ps1 只写在 win.extraResources」隔离，
// 若将来有人把它误挪到顶层，此脚本立即报警。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { getFileMatchers } from 'app-builder-lib/out/fileMatcher.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = load(readFileSync(path.join(root, 'electron-builder.yml'), 'utf8'));

let failures = 0;
const assert = (cond, msg) => {
  console.log(`${cond ? 'ok' : 'FAIL'}: ${msg}`);
  if (!cond) failures++;
};

for (const platform of ['win', 'mac', 'linux']) {
  const destination = path.join(root, 'dist', 'unused');
  const matchers =
    getFileMatchers(config, 'extraResources', destination, {
      macroExpander: (it) => it,
      customBuildOptions: config[platform] ?? {},
      globalOutDir: path.join(root, 'dist'),
      defaultSrc: root,
    }) ?? [];
  // 逐项检查源和目标，避免同名但来源错误、重复复制或脚本被放进公共资源。
  const actual = matchers.map((m) => [path.relative(root, m.from), path.relative(destination, m.to)]);
  const expected = [
    ['examples', 'examples'],
    [path.join('resources', 'hawk-daemon'), 'hawk-daemon'],
  ];
  if (platform === 'win') expected.push([path.join('resources', 'update.ps1'), 'update.ps1']);
  assert(actual.length === expected.length, `${platform}: 资源数 ${actual.length}（预期 ${expected.length}）`);
  for (const [source, target] of expected) {
    const count = actual.filter(([from, to]) => from === source && to === target).length;
    assert(count === 1, `${platform}: ${source} → ${target}（${count} 项）`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} 项断言失败`);
  process.exit(1);
}
console.log('\n全部通过');
