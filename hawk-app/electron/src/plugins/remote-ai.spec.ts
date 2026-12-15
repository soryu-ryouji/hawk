import { afterEach, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { LibraryAccess, type Target } from './library';
import { remoteAiState, remoteSearch } from './remote-ai';

const peer: Target = {
  id: 'host',
  peer_id: 'host',
  label: '工作室',
  kind: 'lan',
  remote: true,
  credential: 'peer-key',
  api_base: 'http://host.example',
};
const access = new LibraryAccess(peer, () => peer, new AbortController().signal);
const ok = (data: unknown) => Response.json({ status: 'success', data });
afterEach(() => {
  vi.restoreAllMocks();
});

it('查询主机索引状态，使用已配对的密钥传入搜索条件和当前视图', async () => {
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(ok({ enabled: true, ready: true, progress: 0.5 }))
    .mockResolvedValueOnce(ok({ ids: ['b', 'a'] }))
    .mockResolvedValueOnce(ok({ ids: [] }));
  expect(await remoteAiState(access)).toMatchObject({ remote: true, enabled: true, ready: true, progress: 0.5 });
  const search = remoteSearch(access);
  const view = { folders: ['Archive'], folders_exact: true };
  expect(await search({ text: ' 蓝色 ' }, view)).toEqual(['b', 'a']);
  expect(await search({ id: 'b' })).toEqual([]);
  const paths = request.mock.calls.map(([url, options]) => {
    expect(options?.headers).toMatchObject({ Authorization: 'Bearer peer-key' });
    expect(options?.redirect).toBe('error');
    return [url, options?.method, options?.body && JSON.parse(String(options.body))];
  });
  expect(paths).toEqual([
    ['http://host.example/api/v1/ai/status', 'GET', undefined],
    ['http://host.example/api/v1/ai/search', 'POST', { text: '蓝色', view }],
    ['http://host.example/api/v1/ai/search', 'POST', { id: 'b', view: {} }],
  ]);
});

it('外部参考图按方向缩小为无元数据的 WebP 后发送', async () => {
  const input = await sharp({ create: { width: 720, height: 360, channels: 3, background: 'blue' } })
    .withMetadata({ orientation: 6 })
    .png()
    .toBuffer();
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(ok({ ids: ['blue'] }));
  await remoteSearch(access)({ image: input });
  const body = JSON.parse(String(request.mock.calls[0][1]?.body));
  const meta = await sharp(Buffer.from(body.image, 'base64')).metadata();
  expect(meta).toMatchObject({ format: 'webp', width: 256, height: 512 });
  expect(meta.exif).toBeUndefined();
});

it('主机离线、返回异常或中途换库时不沿用旧结果，也不重试本地库', async () => {
  let current: Target | null = peer;
  const search = remoteSearch(new LibraryAccess(peer, () => current, new AbortController().signal));
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(ok({ ids: [null] }))
    .mockImplementationOnce(async () => {
      current = null;
      return ok({ ids: ['old'] });
    });
  expect(await remoteAiState(access)).toMatchObject({ remote: true, enabled: false, ready: false });
  await expect(search({ id: 'a' })).rejects.toThrow();
  await expect(search({ id: 'a' })).rejects.toThrow('素材库已切换');
  await expect(search({ id: 'a' })).rejects.toThrow('素材库已切换');
  expect(request).toHaveBeenCalledTimes(3);
});
