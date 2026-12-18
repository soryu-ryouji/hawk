// The desktop host owns DPAPI, configuration and the connection lifetime. No JS
// from a user plugin runs here: Extensions executes it in the shared QuickJS worker.
import { createInterface } from 'node:readline';
import { PluginHost } from '../../hawk-app/electron/src/plugins/host';
import { Extensions, commandRequest } from '../../hawk-app/electron/src/plugins/extensions';
import { startMcp } from '../../hawk-app/electron/src/plugins/mcp';
import { active, LibraryAccess } from '../../hawk-app/electron/src/plugins/library';
import { describe, endpoint, listVisionModels, modelName } from '../../hawk-app/electron/src/plugins/vision';

const host = new PluginHost();
let target, config;
const current = () => target;
const extensions = new Extensions(host, current, () => undefined);
host.register({ id: 'mcp', name: 'Hawk MCP', group: 'builtin', start: () => startMcp(current, config.mcp, () => undefined, host) });
host.register({ id: 'organize', name: 'AI 整理', group: 'builtin',
  commands: [{ id: 'describe', title: '生成整理建议', scope: 'suggest' }],
  start() {
    const lifetime = new AbortController();
    return { state: () => ({ ready: true, status: config.model }), stop: () => lifetime.abort(),
      async run(request, parent) {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(120000), ...(parent ? [parent] : [])]);
        const access = new LibraryAccess(active(current), current, signal);
        await access.requireIds(request.ids);
        const bytes = await access.thumbnail(request.ids[0]);
        const result = await describe(config, config.key, bytes, signal);
        access.check();
        return result;
      } };
  } });
async function dispatch({ op, data }) {
  switch (op) {
    case 'init':
      target = data.target;
      config = data.config;
      extensions.load();
      await host.boot(Object.fromEntries(data.enabled.map(id => [id, true])));
      break;
    case 'toggle': await host.toggle(data.id, data.enabled); break;
    case 'install': await extensions.install(data); break;
    case 'remove': extensions.remove(data); break;
    case 'run': return await host.run(commandRequest.parse(data));
    case 'models': return await listVisionModels(data.endpoint, data.key);
    case 'vision': config = { ...config, endpoint: endpoint(data.endpoint), model: modelName(data.model), key: data.key }; break;
    default: throw new Error('未知插件操作');
  }
  return host.list();
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('close', () => { target = null; host.close(); process.exit(0); });
async function serve() {
  for await (const line of lines) {
    try { process.stdout.write(JSON.stringify({ data: (await dispatch(JSON.parse(line))) ?? null }) + '\n'); }
    catch (error) { process.stdout.write(JSON.stringify({ error: error.message }) + '\n'); }
  }
}
void serve();
