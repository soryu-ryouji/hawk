// @vitest-environment jsdom
// 图片编辑窗口：原图经 RemoteImage 加载，失败时有明确提示与重试，重试成功后恢复图片。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';

const apiMocks = vi.hoisted(() => ({
  fileUrl: vi.fn((id: string, path: string) => `original-${id}-${path}`),
  thumbnailUrl: vi.fn((id: string, size: number) => `thumb-${id}-${size}`),
  itemReplace: vi.fn(),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: apiMocks }));

import ImageEditDialog from './ImageEditDialog.vue';
import { clearUnlockTicket } from '@/shared/api/client';
import { itemKey, useLibraryStore } from '@/domains/library';
import { usePreviewStore } from '../store';
import * as imageEdit from '@/shared/lib/imageEdit';
import type { CardItem, Item } from '@/shared/types';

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
            resolve({ ok: status >= 200 && status < 300, status, headers: new Headers(), blob: async () => blob } as Response);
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
  size: 5,
  star: 0,
  tags: [],
  url: null,
  width: 800,
  resource_kind: 'image',
};

beforeEach(() => {
  setActivePinia(createPinia());
  apiMocks.fileUrl.mockClear();
  apiMocks.itemReplace.mockClear();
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

describe('ImageEditDialog', () => {
  it.each([
    { status: 206, size: 5 },
    { status: 200, size: 10 },
  ])('拒绝用分段或截断的原图覆盖当前文件：%j', async ({ status, size }) => {
    const preview = usePreviewStore();
    const original = { ...item, size };
    preview.openEditor(original);
    const rotate = vi.spyOn(imageEdit, 'rotateImage').mockResolvedValue(new Blob(['rotated']));
    const saving = preview.saveImageEdit(original, 90);
    requests[0].resolve(status);
    expect(await saving).toBe(false);
    expect(rotate).not.toHaveBeenCalled();
    expect(apiMocks.itemReplace).not.toHaveBeenCalled();
  });

  it('读取原图时重新上锁，停止后续编码与写入', async () => {
    const preview = usePreviewStore();
    preview.openEditor(item);
    const rotate = vi.spyOn(imageEdit, 'rotateImage');
    const saving = preview.saveImageEdit(item, 90);
    clearUnlockTicket();
    preview.closeEditor();
    requests[0].resolve();
    expect(await saving).toBe(false);
    expect(rotate).not.toHaveBeenCalled();
    expect(apiMocks.itemReplace).not.toHaveBeenCalled();
  });

  it('替换响应晚于上锁，旧结果不能重新填充详情或关闭新打开的编辑器', async () => {
    const preview = usePreviewStore();
    const library = useLibraryStore();
    preview.openEditor(item);
    vi.spyOn(imageEdit, 'rotateImage').mockResolvedValue(new Blob(['rotated']));
    let finish!: (result: Item) => void;
    apiMocks.itemReplace.mockReturnValueOnce(
      new Promise<Item>((resolve) => {
        finish = resolve;
      }),
    );
    const wrapper = mount(ImageEditDialog, { props: { item }, attachTo: document.body });
    requests[0].resolve();
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[title="顺时针旋转 90°"]')!.click();
    await nextTick();
    document.body.querySelector<HTMLButtonElement>('.save-btn')!.click();
    requests[1].resolve();
    await flushPromises();
    expect(apiMocks.itemReplace).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(document.querySelector('.confirm-mask')).toBeNull();
    clearUnlockTicket();
    preview.closeEditor();
    preview.openEditor(item);
    finish({ ...item, id: 'rotated-id' });
    await flushPromises();
    expect(wrapper.emitted('close')).toBeUndefined();
    expect(library.details.size).toBe(0);
    expect(library.toast).toBeNull();
    wrapper.unmount();
  });

  it('详情未到达也能旋转保存，只替换指定位置并保留同内容的其他文件', async () => {
    const library = useLibraryStore();
    const preview = usePreviewStore();
    const card: CardItem = { id: item.id, path: item.path, name: item.name, ext: 'png', width: 800, height: 600, star: 0, size: 5, resource_kind: 'image' };
    const copy = { ...item, path: 'another/edit.png', paths: ['another/edit.png', item.path] };
    const copyKey = itemKey(copy.id, copy.path);
    const oldKey = itemKey(card.id, card.path);
    library.details.set(copyKey, copy);
    preview.previewId = oldKey;
    preview.openEditor(card);

    const rotated = new Blob(['rotated'], { type: 'image/png' });
    const rotate = vi.spyOn(imageEdit, 'rotateImage').mockResolvedValueOnce(rotated);
    const updated = { ...item, id: 'rotated-id', width: 600, height: 800 };
    apiMocks.itemReplace.mockResolvedValueOnce(updated);
    const wrapper = mount(ImageEditDialog, { props: { item: preview.editorTarget! }, attachTo: document.body });
    requests[0].resolve();
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[title="顺时针旋转 90°"]')!.click();
    await nextTick();
    document.body.querySelector<HTMLButtonElement>('.save-btn')!.click();
    expect(requests[1].url).toBe('original-edit-id-folder/edit.png');
    // 先发出保存请求，旧详情才返回。替换完成后应移除该位置的旧键。
    library.details.set(oldKey, item);
    requests[1].resolve();
    await flushPromises();

    expect(rotate).toHaveBeenCalledWith(expect.any(Blob), 90, 'png');
    expect(apiMocks.itemReplace).toHaveBeenCalledExactlyOnceWith(card.id, rotated, card.path);
    expect(library.details.get(copyKey)).toEqual(copy);
    expect(library.details.has(oldKey)).toBe(false);
    expect(preview.previewId).toBe(itemKey(updated.id, updated.path));
    expect(preview.previewItem).toEqual(updated);
    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });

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
