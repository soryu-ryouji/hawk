import { describe, it, expect, vi } from 'vitest';
import { PluginHost } from './host';
import { VectorIndex, unit } from './vectors';
describe('插件注册与启停', () => {
  it('隔离启动错误，重复开启幂等，关闭释放服务', async () => {
    const host = new PluginHost();
    const stop = vi.fn();
    const start = vi.fn(() => ({ state: () => ({ port: 9000 }), stop }));
    const def = { group: 'tools' as const, name: '服务', description: 'test', defaultOn: true };
    host.register({ ...def, id: 'ok', start });
    host.register({
      ...def,
      id: 'bad',
      start: () => {
        throw new Error('端口已占用');
      },
    });
    await host.boot({});
    await host.toggle('ok', true);
    expect(host.list()[1]).toMatchObject({ enabled: false, error: '端口已占用' });
    expect(start).toHaveBeenCalledTimes(1);
    await host.toggle('ok', false);
    await expect(
      host.toggle('ok', true, () => {
        throw new Error('写入失败');
      }),
    ).rejects.toThrow('写入失败');
    expect(stop).toHaveBeenCalledTimes(2);
    expect(host.list()[0].enabled).toBe(false);
    await host.toggle('ok', true);
    host.close();
    expect(stop).toHaveBeenCalledTimes(3);
  });
  it('退出时不接收延迟启动的插件', async () => {
    const host = new PluginHost();
    const stop = vi.fn();
    host.register({ group: 'tools', name: 'x', description: '', id: 'x', start: async () => ({ state: () => ({}), stop }) });
    const activation = host.toggle('x', true);
    host.close();
    await expect(activation).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
  });
});
it('向量排序严格限定可见集合，过滤参考图，按内容去重并清理失效缓存', () => {
  const db = new VectorIndex(':memory:');
  try {
    const x = unit(Float32Array.of(1, 0));
    db.put('a', x);
    db.put('b', unit(Float32Array.of(5, 1)));
    db.put('c', unit(Float32Array.of(0, 1)));
    db.put('hidden', x);
    const visible = new Set(['a', 'b', 'c', 'new']);
    expect(
      db.rank(
        [...visible].map((id) => ({ id, path: id })),
        x,
        { source: 'a' },
      ),
    ).toEqual(['b']);
    expect(db.reconcile(visible)).toEqual(['new']);
    expect(db.rank([{ id: 'hidden', path: '' }], x)).toEqual([]);
    expect(() => unit(Float32Array.of(0, 0))).toThrow();
  } finally {
    db.close();
  }
});
