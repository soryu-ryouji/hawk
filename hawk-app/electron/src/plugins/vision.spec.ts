import { afterEach, expect, it, vi } from 'vitest';
import { describe as describeImage, listVisionModels, endpoint, defaults } from './vision';
import { PluginHost } from './host';
import sharp from 'sharp';

afterEach(() => vi.unstubAllGlobals());
it('限制模型服务地址，明确区分本机与外部服务', () => {
  expect(endpoint('http://localhost:11434/v1/')).toBe('http://localhost:11434/v1');
  expect(endpoint('https://example.org/v1')).toBe('https://example.org/v1');
  for (const url of [
    'file:///tmp/test',
    'http://example.org/v1',
    'https://me:secret@example.org',
    'https://example.org/v1?key=x',
    'http://localhost.example.org',
  ])
    expect(() => endpoint(url)).toThrow();
});
it('仅读取模型 ID，视觉请求只发送压缩图片和指令，去掉重复标签与路径分隔符', async () => {
  const answer = { description: '蓝色背景', tags: ['蓝色', ' 蓝色 '], category: '图形', name: '蓝色/背景' };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'vision' }, { id: 'vision' }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
  vi.stubGlobal('fetch', fetcher);
  expect(await listVisionModels(defaults.endpoint, 'key')).toEqual(['vision']);
  const image = await sharp({ create: { width: 600, height: 400, channels: 3, background: 'blue' } })
    .webp()
    .toBuffer();
  const suggestion = await describeImage(defaults, 'key', image, new AbortController().signal);
  expect(suggestion).toMatchObject({ tags: ['蓝色'], name: '蓝色 背景' });
  const [url, options] = fetcher.mock.calls[1];
  expect(url).toBe(defaults.endpoint + '/chat/completions');
  expect(options).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer key' } });
  const content = JSON.parse(String(options?.body)).messages[0].content;
  const jpeg = Buffer.from(content[0].image_url.url.split(',')[1], 'base64');
  expect(await sharp(jpeg).metadata()).toMatchObject({ width: 512, format: 'jpeg' });
});
it('不泄露错误响应，不接受无结构的模型输出', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(new Response('secret', { status: 401 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'invalid' } }] })),
  );
  await expect(listVisionModels(defaults.endpoint, '')).rejects.toThrow('请检查密钥');
  const bytes = await sharp({ create: { width: 40, height: 10, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  await expect(describeImage(defaults, '', bytes, new AbortController().signal)).rejects.toThrow('格式有误');
});
it('建议命令每次只接受一张素材并校验插件返回值', async () => {
  const host = new PluginHost();
  const run = vi
    .fn()
    .mockResolvedValueOnce({ category: '示例', id: 'other' })
    .mockResolvedValueOnce({ tags: ['x'.repeat(81)] });
  host.register({
    id: 'test.suggest',
    group: 'external',
    name: '建议',
    description: 'test',
    commands: [{ id: 'test', title: '整理', scope: 'suggest' }],
    start: () => ({ state: () => ({ ready: true }), stop: vi.fn(), run }),
  });
  await host.toggle('test.suggest', true);
  const request = { plugin: 'test.suggest', command: 'test', ids: ['one'] };
  await expect(host.run({ ...request, ids: ['one', 'two'] })).rejects.toThrow('一张素材');
  await expect(host.run(request)).resolves.toEqual({ description: '', tags: [], category: '示例', name: '' });
  await expect(host.run(request)).rejects.toThrow('格式无效');
  host.close();
});
