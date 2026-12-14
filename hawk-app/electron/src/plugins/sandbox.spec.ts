import { readFileSync } from 'node:fs';
import { it, expect, vi } from 'vitest';
import { executeScript } from './sandbox';
import { PluginHost } from './host';
import { commandRequest } from './extensions';
import type { CommandRequest } from '../ipc-contract';

const source = readFileSync(new URL('../../../examples/orientation.hawk.js', import.meta.url), 'utf8');

it('从外部脚本读取命令，注册期间没有库方法，按选区数据计算并组合 API 请求', async () => {
  const invoke = vi.fn(async (name: string, input: unknown) => {
    if (name === 'search')
      return [
        { id: 'a', width: 120, height: 80, tags: [] },
        { id: 'b', width: 90, height: 120, tags: ['竖图'] },
        { id: 'c', width: 100, height: 100, tags: [] },
      ];
    if (name === 'organize') return { updated: 1 };
    throw Error(String(input));
  });
  const manifest = await executeScript({ source, methods: [] }, invoke);
  expect(manifest.id).toBe('studio.orientation');
  expect(manifest.commands).toHaveLength(3);
  expect(invoke).not.toHaveBeenCalled();
  const ids = ['a', 'b', 'c'];
  const methods = ['search', 'organize'];
  expect(await executeScript({ source, methods, ids, command: 'tag' }, invoke)).toBe('已标记 2 张图片');
  expect(invoke.mock.calls).toEqual([
    ['search', { ids, limit: 50 }],
    ['organize', { ids: ['a'], add_tags: ['横图'] }],
    ['organize', { ids: ['c'], add_tags: ['方图'] }],
  ]);
  expect(await executeScript({ source, methods, command: 'ratio', input: '1:1' }, invoke)).toEqual(['c']);
  expect(await executeScript({ source, methods, command: 'summary' }, invoke)).toBe('横图 1 · 竖图 1 · 方图 1');
});
it('脚本无法使用宿主进程、网络或 require，错误和死循环不会阻塞后续调用', async () => {
  const run = (body: string) => executeScript({ methods: [], source: 'hawk.define({commands:[{id:"go",run(){' + body + '}}]})', command: 'go' }, vi.fn());
  await expect(run('return [typeof require,typeof process,typeof fetch,typeof document]')).resolves.toEqual(Array(4).fill('undefined'));
  await expect(run('while(true){}')).rejects.toThrow();
  await expect(run('return "ok"')).resolves.toBe('ok');
});
it('命令需已注册并启用，停用或移除后马上撤回，拒绝伪造路径', async () => {
  const host = new PluginHost();
  const request: CommandRequest = { plugin: 'example.test', command: 'test', ids: ['a'] };
  const run = vi.fn(async () => 42);
  const stop = vi.fn();
  const def = {
    group: 'external' as const,
    id: request.plugin,
    name: 'Test',
    description: '',
    commands: [{ id: 'test', title: 'Test', scope: 'selection' as const }],
    start: () => ({ state: () => ({}), run, stop }),
  };
  host.register(def);
  await expect(host.run(request)).rejects.toThrow();
  await host.boot({ [request.plugin]: true });
  await expect(host.run({ ...request, ids: [] })).rejects.toThrow();
  await expect(host.run({ ...request, command: 'other' })).rejects.toThrow();
  expect(commandRequest.safeParse({ ...request, plugin: '../file' }).success).toBe(false);
  expect(await host.run(request)).toBe(42);
  await host.toggle(request.plugin, false);
  await expect(host.run(request)).rejects.toThrow();
  await host.toggle(request.plugin, true);
  host.remove(request.plugin);
  await expect(host.run(request)).rejects.toThrow();
  expect(stop).toHaveBeenCalledTimes(2);
  expect(host.list()).toEqual([]);
});
