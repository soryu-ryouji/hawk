// Build the same web client and plugin runtime used by hawk-app, without Electron.
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const app = resolve(import.meta.dirname, '../../hawk-app');
const require = createRequire(join(app, 'package.json'));
const { build } = require('esbuild');
const vite = await import(pathToFileURL(require.resolve('vite')).href);
const output = resolve(process.argv[2]);
const dir = join(output, 'plugins');
rmSync(output, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
process.chdir(app);
await vite.build({ build: { outDir: join(output, 'web'), emptyOutDir: true }, logLevel: 'warn' });
const plugins = join(app, 'electron/src/plugins');
const opts = { bundle: true, platform: 'node', format: 'cjs', target: 'node26', minify: true, legalComments: 'eof' };
await build({ ...opts, entryPoints: [join(plugins, 'worker.ts')], outfile: join(dir, 'plugin-worker.cjs') });
await build({ ...opts, entryPoints: [join(import.meta.dirname, 'plugins.mjs')], outfile: join(dir, 'host.cjs'),
  external: ['sharp'], plugins: [{ name: 'windows-paths', setup(ctx) {
    ctx.onResolve({filter: /^\.\.\/paths$/}, () => ({ path: 'paths', namespace: 'win' }));
    ctx.onLoad({filter: /.*/, namespace: 'win'}, () => ({contents: 'export const CONFIG_DIR=process.argv[2], ELECTRON_DIR=__dirname;'}));
  }}] });
const copied = new Set();
function copyPackage(name) {
  if (copied.has(name)) return;
  copied.add(name);
  const path = join(app, 'node_modules', name);
  const pkg = require(join(path, 'package.json'));
  cpSync(path, join(dir, 'node_modules', name), { recursive: true });
  for (const dep of Object.keys(pkg.dependencies ?? {})) copyPackage(dep);
}
copyPackage('sharp');
copyPackage('@img/sharp-win32-x64');
cpSync(process.execPath, join(dir, 'node.exe'));
cpSync(join(dirname(process.execPath), 'LICENSE'), join(dir, 'NODE-LICENSE.txt'));
writeFileSync(join(dir, 'runtime.txt'), process.version);
