// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({ fileUrl: vi.fn(() => 'http://localhost/file') }));
vi.mock('@/shared/api/endpoints', () => ({ api: apiMocks }));
vi.mock('@/shared/api/client', () => ({ unlockQueryValue: () => null }));
const platform = vi.hoisted(() => ({ hasShell: false, shell: { saveFile: vi.fn() } }));
vi.mock('@/shared/lib/platform', () => platform);

import { saveItemToDisk } from './saveItem';
import { copyImageToClipboard } from './clipboard';
import type { Item } from '@/shared/types';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  apiMocks.fileUrl.mockClear();
  platform.hasShell = false;
  platform.shell.saveFile.mockReset();
});

describe('原文件保存', () => {
  it('远程另存为传递所选文件的字节数，并保留用户取消结果', async () => {
    platform.hasShell = true;
    platform.shell.saveFile.mockResolvedValueOnce('cancelled');
    const item = { id: 'hash', path: '目录/文件.MOV', size: 2 ** 32 + 1 };
    await expect(saveItemToDisk(item)).resolves.toBe('cancelled');
    expect(platform.shell.saveFile).toHaveBeenCalledExactlyOnceWith({ ...item, filename: '文件.MOV', unlock: undefined });
  });
  it.each([403, 206, 200])('复制时在用户手势内调用 write，但不把失败或截断的响应交给剪贴板：HTTP %i', async (status) => {
    const write = vi.fn(async ([image]: { data: Record<string, Promise<Blob>> }[]) => {
      await image.data['image/png'];
    });
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('navigator', { clipboard: { write } });
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ab', { status, headers: { 'Content-Type': 'image/png' } })),
    );
    const copied = copyImageToClipboard({ id: 'id', path: 'a.png', size: 4 });
    expect(write).toHaveBeenCalledOnce();
    await expect(copied).rejects.toThrow(/图片/);
  });

  it('浏览器只确认发起下载，不声称保存完成；直连原文件 URL 不整读 Blob', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const item = { id: 'hash', path: '视频/片段.mp4', name: '片段', ext: 'mp4' } as Item;
    await expect(saveItemToDisk(item)).resolves.toBe('requested');
    expect(apiMocks.fileUrl).toHaveBeenCalledWith('hash', '视频/片段.mp4');
    expect(click).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('a')).toBeNull();
  });
});
