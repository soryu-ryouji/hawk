// @vitest-environment jsdom
// RemoteImage：错误槽/占位槽、重试、以及 state 事件携带发出时的 stateKey。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import RemoteImage from './RemoteImage.vue';

interface PendingRequest {
  url: string;
  settled: boolean;
  resolve(status?: number): void;
}

const blobUrls = new WeakMap<Blob, string>();
let generated = 0;
let requests: PendingRequest[] = [];

function imageResponse(url: string, status: number): Response {
  const blob = new Blob(['image'], { type: 'image/webp' });
  blobUrls.set(blob, `blob:${url}:${++generated}`);
  return { ok: status >= 200 && status < 300, status, blob: async () => blob } as Response;
}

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
            resolve(imageResponse(url, status));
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

beforeEach(() => {
  generated = 0;
  installFetch();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn((blob: Blob) => blobUrls.get(blob) ?? 'blob:unknown'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  else delete (URL as unknown as Record<string, unknown>).createObjectURL;
  if (originalRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
});

function errorSlot(slotProps: { retry: () => void }) {
  return h('button', { class: 'retry-btn', onClick: slotProps.retry }, '重试');
}

describe('RemoteImage', () => {
  it('加载失败渲染错误槽；state 携带发出时的 stateKey；重试成功后恢复图片', async () => {
    const wrapper = mount(RemoteImage, {
      props: { src: 'img-url', alt: '示例图', stateKey: 'key-a', imageOptions: { retries: 0 } },
      slots: {
        placeholder: () => h('div', { class: 'placeholder' }, '加载中'),
        error: errorSlot,
      },
    });
    await nextTick();
    expect(wrapper.find('.placeholder').exists()).toBe(true);
    expect(requests).toHaveLength(1);
    expect(wrapper.emitted('state')).toEqual([['loading', 'key-a']]);

    requests[0].resolve(404);
    await flushPromises();
    await nextTick();
    expect(wrapper.find('.placeholder').exists()).toBe(false);
    expect(wrapper.find('.retry-btn').exists()).toBe(true);
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.emitted('state')?.at(-1)).toEqual(['error', 'key-a']);

    await wrapper.find('.retry-btn').trigger('click');
    expect(requests).toHaveLength(2);
    expect(wrapper.emitted('state')?.at(-1)).toEqual(['loading', 'key-a']);
    expect(wrapper.find('.placeholder').exists()).toBe(true);

    requests[1].resolve(200);
    await flushPromises();
    await nextTick();
    const img = wrapper.find('img');
    expect(img.exists()).toBe(true);
    // 首次 404 的响应也会生成一个（未使用的）blob 序号；重试成功拿到第 2 个 ObjectURL。
    expect(img.attributes('src')).toBe('blob:img-url:2');
    expect(img.attributes('alt')).toBe('示例图');
    await img.trigger('load');
    expect(wrapper.emitted('state')?.at(-1)).toEqual(['ready', 'key-a']);
    expect(wrapper.find('.placeholder').exists()).toBe(false);
    wrapper.unmount();
  });

  it('ObjectURL 解码失败也进入错误槽，重试后重新走加载器', async () => {
    const wrapper = mount(RemoteImage, {
      props: { src: 'decode-url', stateKey: 2, imageOptions: { retries: 0 } },
      slots: { error: errorSlot },
    });
    await nextTick();
    requests[0].resolve(200);
    await flushPromises();
    await nextTick();
    const first = wrapper.find('img');
    expect(first.exists()).toBe(true);

    await first.trigger('error');
    await nextTick();
    expect(wrapper.find('.retry-btn').exists()).toBe(true);
    expect(wrapper.emitted('state')?.at(-1)).toEqual(['error', 2]);

    await wrapper.find('.retry-btn').trigger('click');
    expect(requests).toHaveLength(2);
    expect(wrapper.emitted('state')?.at(-1)).toEqual(['loading', 2]);
    requests[1].resolve(200);
    await flushPromises();
    await nextTick();
    const second = wrapper.find('img');
    expect(second.exists()).toBe(true);
    expect(second.attributes('src')).toBe('blob:decode-url:2');
    await second.trigger('load');
    expect(wrapper.emitted('state')?.at(-1)).toEqual(['ready', 2]);
    wrapper.unmount();
  });

  it.each(['请求失败', '解码失败'])('默认占位在等待期间及%s时不渲染缺图的 img', async (failure) => {
    const wrapper = mount(RemoteImage, { props: { src: 'plain-url', stateKey: 'plain', imageOptions: { retries: 0 } } });
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.attributes('aria-hidden')).toBe('true');
    requests[0].resolve(failure === '请求失败' ? 404 : 200);
    await flushPromises();
    if (failure === '解码失败') await wrapper.get('img').trigger('error');
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.attributes('aria-hidden')).toBe('true');
    expect(wrapper.emitted('state')?.at(-1)).toEqual(['error', 'plain']);
    wrapper.unmount();
  });
});
