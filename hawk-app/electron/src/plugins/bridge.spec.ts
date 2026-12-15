import { it, expect, vi } from 'vitest';
import { startAiBridge } from './bridge';

it('独立的 daemon 凭证只开放当前主机的索引，停用和切库时拒绝过期查询', async () => {
  const search = vi.fn(async () => ['a']);
  const service = { search, state: () => ({ ready: true, progress: 0.8, status: 'private filename' }) };
  let on = false;
  const bridge = await startAiBridge(() => (on ? service : undefined));
  const url = 'http://127.0.0.1:' + bridge.env.HAWK_AI_PORT;
  const headers = { Authorization: 'Bearer ' + bridge.env.HAWK_AI_TOKEN };
  const query = (data: unknown) => fetch(url + '/search', { method: 'POST', headers, body: JSON.stringify(data) });
  try {
    expect((await fetch(url + '/status')).status).toBe(403);
    expect((await fetch(url + '/status', { headers: { ...headers, Origin: 'http://localhost' } })).status).toBe(403);
    expect(await (await fetch(url + '/status', { headers })).json()).toEqual({ enabled: false, ready: false });
    expect((await query({ id: 'a' })).status).toBe(503);
    on = true;
    expect(await (await fetch(url + '/status', { headers })).json()).toEqual({ enabled: true, ready: true, progress: 0.8 });
    for (const data of [{}, { text: 'x', id: 'a' }, { text: 'x', view: { in_trash: true } }, { image: 'aW52YWxpZA==' }, { text: 'x', url: 'url' }]) {
      expect((await query(data)).status).toBe(400);
    }
    expect(search).not.toHaveBeenCalled();
    expect(await (await query({ text: '海报', view: { tags: ['蓝色'] } })).json()).toEqual({ ids: ['a'] });
    expect(search).toHaveBeenLastCalledWith({ text: '海报' }, { tags: ['蓝色'] });
    search.mockImplementationOnce(async () => {
      on = false;
      return ['changed'];
    });
    expect((await query({ id: 'b' })).status).toBe(503);
  } finally {
    bridge.stop();
  }
});
