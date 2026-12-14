import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApi } from './client';
import { api } from './endpoints';

vi.mock('@/shared/lib/platform', () => ({ hasShell: false }));

describe('素材二进制提交', () => {
  const send = vi.fn<typeof fetch>();

  beforeEach(() => {
    configureApi({ api: 'http://localhost', credential: 'test' });
    send.mockReset().mockResolvedValue(Response.json({ status: 'success', data: {} }));
    vi.stubGlobal('fetch', send);
  });

  afterEach(() => vi.unstubAllGlobals());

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
    expect(request.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
    expect(request.headers.get('X-Hawk-Client')).toBe('web');
    const form = await request.formData();
    expect(form.get('id')).toBe('hash');
    expect(form.get('path')).toBe('收藏/原图.png');
    const file = form.get('file') as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });
});
