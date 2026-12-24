// @vitest-environment jsdom
// 图片编辑窗口：原图经 RemoteImage 加载，失败时有明确提示与重试，重试成功后恢复图片。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';

const apiMocks = vi.hoisted(() => ({
  fileUrl: vi.fn((id: string, path: string) => `original-${id}-${path}`),
  thumbnailUrl: vi.fn((id: string, size: number) => `thumb-${id}-${size}`),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: apiMocks }));

import ImageEditDialog from './ImageEditDialog.vue';
import type { Item } from '@/shared/types';

interface PendingRequest {
  url: string;
  settled: boolean;
  resolve(status?: number): void;
}

const blobUrls = new WeakMap<Blob, string>();
let requests: PendingRequest[] = [];

function installFetch() {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      return new Promise<Response>((resolve, reject) => {
        const request: PendingRequest = {
          url,
          settled: false,
          resolve: (status = 200) => {
            if (request.settled) return;
            request.settled = true;
            const blob = new Blob(['image'], { type: 'image/png' });
            blobUrls.set(blob, `blob:${url}`);
            resolve({ ok: status >= 200 && status < 300, status, blob: async () => blob } as Response);
          },
        };
        init?.signal?.addEventListener('abort', () => {
          request.settled = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
        requests.push(request);
      });
    }),
  );
}

const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

const item: Item = {
  annotation: null,
  categories: [],
  ext: 'png',
  folders: [],
  height: 600,
  id: 'edit-id',
  modification_time: 1,
  name: '可编辑图片',
  palette: [],
  path: 'folder/edit.png',
  paths: ['folder/edit.png'],
  size: 1024,
  star: 0,
  tags: [],
  url: null,
  width: 800,
  resource_kind: 'image',
};

beforeEach(() => {
  setActivePinia(createPinia());
  apiMocks.fileUrl.mockClear();
  installFetch();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn((blob: Blob) => blobUrls.get(blob) ?? 'blob:unknown'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  else delete (URL as unknown as Record<string, unknown>).createObjectURL;
  if (originalRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
});

describe('ImageEditDialog 原图加载', () => {
  it('失败时显示明确错误与重试，重试成功后展示图片并带 alt', async () => {
    const wrapper = mount(ImageEditDialog, { props: { item }, attachTo: document.body });
    await nextTick();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('original-edit-id-folder/edit.png');
    expect(document.body.querySelector('.load-hint')?.textContent).toContain('正在加载原图');

    requests[0].resolve(404);
    await flushPromises();
    await nextTick();
    expect(document.body.querySelector('.load-error')?.textContent).toContain('原图加载失败');
    const retry = document.body.querySelector<HTMLButtonElement>('.retry-btn');
    expect(retry?.textContent).toBe('重试');

    retry!.click();
    await nextTick();
    expect(requests).toHaveLength(2);
    expect(document.body.querySelector('.load-hint')?.textContent).toContain('正在加载原图');

    requests[1].resolve(200);
    await flushPromises();
    await nextTick();
    const img = document.body.querySelector<HTMLImageElement>('.overlay .image');
    expect(img?.getAttribute('src')).toBe('blob:original-edit-id-folder/edit.png');
    expect(img?.getAttribute('alt')).toBe('可编辑图片');
    expect(document.body.querySelector('.load-error')).toBeNull();
    expect(document.body.querySelector('.load-hint')).toBeNull();
    wrapper.unmount();
  });
});
