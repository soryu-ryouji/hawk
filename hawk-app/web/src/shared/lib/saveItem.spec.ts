// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({ fileUrl: vi.fn(() => 'http://localhost/file') }));
vi.mock('@/shared/api/endpoints', () => ({ api: apiMocks }));
vi.mock('@/shared/api/client', () => ({ unlockQueryValue: () => null }));
vi.mock('@/shared/lib/platform', () => ({ hasShell: false, shell: { saveFile: vi.fn() } }));

import { saveItemToDisk } from './saveItem';
import type { Item } from '@/shared/types';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  apiMocks.fileUrl.mockClear();
});

describe('Web 原文件保存', () => {
  it('直接点击带 path 的原文件 URL，不 fetch 或创建 Blob', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const item = { id: 'hash', path: '视频/片段.mp4', name: '片段', ext: 'mp4' } as Item;
    await expect(saveItemToDisk(item)).resolves.toBe('saved');
    expect(apiMocks.fileUrl).toHaveBeenCalledWith('hash', '视频/片段.mp4');
    expect(click).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('a')).toBeNull();
  });
});
