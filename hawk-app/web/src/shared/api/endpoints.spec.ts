import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApi, initApi } from './client';
import { api } from './endpoints';

vi.mock('@/shared/lib/platform', () => ({ hasShell: false }));

describe('HTTP 请求', () => {
  const send = vi.fn<typeof fetch>();

  beforeEach(() => {
    configureApi({ api: 'http://localhost', credential: 'test' });
    send.mockReset().mockImplementation(async () => Response.json({ status: 'success', data: {} }));
    vi.stubGlobal('fetch', send);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('浏览器只向同源登录接口提交一次密钥，后续请求与退出使用 Cookie', async () => {
    vi.stubGlobal('location', { origin: 'http://localhost', search: '?token=unused', hash: '#api=http://other&token=ignored' });
    initApi();
    await api.appSession('test-key');
    await api.startupStatus();
    await api.deleteAppSession();
    const requests = send.mock.calls.map(([url, init]) => new Request(url, init));
    expect(requests.map((r) => [r.method, r.url])).toEqual([
      ['POST', 'http://localhost/api/v1/app/session'],
      ['GET', 'http://localhost/api/v1/app/startup'],
      ['DELETE', 'http://localhost/api/v1/app/session'],
    ]);
    expect(await requests[0].json()).toEqual({ access_key: 'test-key' });
    for (const request of requests) {
      expect(request.headers.has('Authorization')).toBe(false);
      expect(request.headers.get('X-Hawk-Client')).toBe('web');
    }
  });

  it('上传保留文件名和可重复的元数据字段', async () => {
    await api.itemUpload(new File(['content'], '原图.png'), {
      folder_path: '收藏',
      tags: ['a', 'b'],
      categories: ['图'],
      skip_existing: true,
    });
    const [url, init] = send.mock.calls[0];
    expect(String(url)).toBe('http://localhost/api/v1/item/upload');
    const form = init!.body as FormData;
    expect((form.get('file') as File).name).toBe('原图.png');
    expect(form.get('folder_path')).toBe('收藏');
    expect(form.getAll('tags')).toEqual(['a', 'b']);
    expect(form.getAll('categories')).toEqual(['图']);
    expect(form.get('skip_existing')).toBe('true');
  });

  it('替换直接发送原始字节、id 和位置，交给 fetch 填写 multipart 边界', async () => {
    const bytes = new Uint8Array([0, 0xff, 0x80, 0x41]);
    await api.itemReplace('hash', new Blob([bytes], { type: 'image/png' }), '收藏/原图.png');
    const [url, init] = send.mock.calls[0];
    expect(String(url)).toBe('http://localhost/api/v1/item/replace');
    const request = new Request(url, init);
    expect(request.headers.get('Authorization')).toBe('Bearer test');
    expect(request.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
    expect(request.headers.get('X-Hawk-Client')).toBe('web');
    const form = await request.formData();
    expect(form.get('id')).toBe('hash');
    expect(form.get('path')).toBe('收藏/原图.png');
    const file = form.get('file') as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });

  it('原文件 URL 传递位置并附加当前解锁票据', async () => {
    const { addUnlockTicket, clearUnlockTickets } = await import('./client');
    clearUnlockTickets();
    expect(api.fileUrl('a/b', '收藏/片段 #1.mp4')).toBe('http://localhost/api/v1/item/file?id=a%2Fb&path=%E6%94%B6%E8%97%8F%2F%E7%89%87%E6%AE%B5%20%231.mp4');
    addUnlockTicket('folder', '收藏', 'ticket');
    expect(api.fileUrl('hash', '收藏/片段.mp4')).toContain('&unlock=ticket');
    clearUnlockTickets();
  });
});
