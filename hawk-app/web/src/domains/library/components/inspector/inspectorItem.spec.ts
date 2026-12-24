// @vitest-environment jsdom
// 检查器单选预览：RemoteImage 加载成功有 alt；失败显示可读/可访问的失败占位。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';

const apiMocks = vi.hoisted(() => ({
  thumbnailUrl: vi.fn((id: string, size?: number) => `thumb-${id}-${size ?? 1024}`),
  fileUrl: vi.fn((id: string, path: string) => `original-${id}-${path}`),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: apiMocks }));

import InspectorItem from './InspectorItem.vue';
import { itemKey, useLibraryStore } from '@/domains/library';
import type { Item, SkeletonItem } from '@/shared/types';

window.matchMedia =
  window.matchMedia ??
  ((query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }) as MediaQueryList);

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
            const blob = new Blob(['image'], { type: 'image/webp' });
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
  ext: 'jpg',
  folders: [],
  height: 800,
  id: 'insp',
  modification_time: 1,
  name: '示例图',
  palette: [],
  path: '示例图.jpg',
  paths: ['示例图.jpg'],
  size: 100,
  star: 0,
  tags: [],
  url: null,
  width: 1200,
  resource_kind: 'image',
};

const skeleton: SkeletonItem = {
  id: item.id,
  path: item.path,
  size: item.size,
  star: item.star,
  width: item.width,
  height: item.height,
  resource_kind: item.resource_kind,
};

function mountInspector() {
  const store = useLibraryStore();
  store.skeleton = [skeleton];
  store.details = new Map([[itemKey(item.id, item.path), item]]);
  store.select(itemKey(item.id, item.path));
  return mount(InspectorItem, { attachTo: document.body });
}

beforeEach(() => {
  setActivePinia(createPinia());
  apiMocks.thumbnailUrl.mockClear();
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

describe('InspectorItem 预览', () => {
  it('加载失败显示带可访问名称的失败占位', async () => {
    const wrapper = mountInspector();
    await nextTick();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('thumb-insp-1024');
    requests[0].resolve(403);
    await flushPromises();
    await nextTick();

    const fallback = document.body.querySelector('.preview-failed');
    expect(fallback?.textContent).toBe('预览加载失败');
    expect(fallback?.getAttribute('role')).toBe('img');
    expect(fallback?.getAttribute('aria-label')).toBe('示例图 预览加载失败');
    expect(document.body.querySelector('.preview img')).toBeNull();
    wrapper.unmount();
  });

  it('加载成功时预览图片带 alt', async () => {
    const wrapper = mountInspector();
    await nextTick();
    expect(requests).toHaveLength(1);
    requests[0].resolve(200);
    await flushPromises();
    await nextTick();

    const img = document.body.querySelector<HTMLImageElement>('.preview img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('blob:thumb-insp-1024');
    expect(img?.getAttribute('alt')).toBe('示例图');
    expect(document.body.querySelector('.preview-failed')).toBeNull();
    wrapper.unmount();
  });
});
