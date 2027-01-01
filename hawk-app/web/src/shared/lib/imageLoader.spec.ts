import { afterEach, describe, expect, it, vi } from 'vitest';
import { createImageLoader, ORIGINAL_LOAD_OPTIONS, THUMBNAIL_LOAD_OPTIONS } from './imageLoader';

interface PendingRequest {
  url: string;
  init?: RequestInit;
  resolve(response: Response): void;
  reject(error: unknown): void;
}

function okResponse(body = 'image'): Response {
  return { ok: true, status: 200, blob: async () => new Blob([body]) } as Response;
}

function statusResponse(status: number): Response {
  return { ok: false, status, blob: async () => new Blob() } as Response;
}

function fakeFetch() {
  const requests: PendingRequest[] = [];
  const fetch = vi.fn(
    (input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const request: PendingRequest = { url: String(input), init, resolve, reject };
        requests.push(request);
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }),
  );
  return { fetch, requests };
}

function loaderFrom(fetch: typeof globalThis.fetch, options: { maxConcurrent?: number; reservedCriticalSlots?: number } = {}) {
  let next = 0;
  const createObjectURL = vi.fn((_blob: Blob) => `blob:test-${++next}`);
  const revokeObjectURL = vi.fn((_url: string) => {});
  const loader = createImageLoader({ fetch, createObjectURL, revokeObjectURL, ...options });
  return { loader, createObjectURL, revokeObjectURL };
}

/** 让 fetch/blob/加载器内部的多段 await 链跑完 */
async function flush() {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createImageLoader', () => {
  it('仅借用相同 URL 已完成且仍被持有的资源，借用期间保留原 ObjectURL', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader, revokeObjectURL } = loaderFrom(fetch);
    const url = 'thumb?size=512&unlock=one';
    const card = loader.acquire(url);
    expect(loader.acquireReady(url)).toBeNull();
    requests[0].resolve(okResponse());
    await card.promise;
    expect(loader.isReady(url)).toBe(true);
    expect(loader.acquireReady('thumb?size=512&unlock=two')).toBeNull();
    expect(loader.acquireReady('thumb?size=512')).toBeNull();
    const preview = loader.acquireReady(url)!;
    expect(preview.src).toBe('blob:test-1');
    card.release();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    preview.release();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-1');
    expect(loader.acquireReady(url)).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('合并同一 URL 的在途请求，最后一个订阅者释放时才撤销 ObjectURL', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader, revokeObjectURL } = loaderFrom(fetch);
    const first = loader.acquire('thumb-1', THUMBNAIL_LOAD_OPTIONS);
    const second = loader.acquire('thumb-1', THUMBNAIL_LOAD_OPTIONS);

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('thumb-1');
    // 走默认缓存模式，复用 Chromium HTTP 缓存；不追加 cache-bust 参数。
    expect(requests[0].init?.cache).toBe('default');
    expect(requests[0].init?.signal).toBeInstanceOf(AbortSignal);

    requests[0].resolve(okResponse());
    await flush();
    expect(await first.promise).toEqual({ status: 'loaded', url: 'blob:test-1' });
    expect(await second.promise).toEqual({ status: 'loaded', url: 'blob:test-1' });

    // 仍在使用的 ObjectURL 不能回收；已加载的同一 URL 再有订阅者直接共享结果。
    first.release();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    const third = loader.acquire('thumb-1', THUMBNAIL_LOAD_OPTIONS);
    expect(requests).toHaveLength(1);
    expect(await third.promise).toEqual({ status: 'loaded', url: 'blob:test-1' });

    second.release();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    third.release();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-1');
  });

  it('最后一个订阅者释放时确定性取消在途请求：不报错、不重试、不回收不存在的 ObjectURL', async () => {
    vi.useFakeTimers();
    const { fetch, requests } = fakeFetch();
    const { loader, createObjectURL, revokeObjectURL } = loaderFrom(fetch);
    const handle = loader.acquire('thumb', { ...THUMBNAIL_LOAD_OPTIONS, retries: 3, retryDelayMs: 100 });

    handle.release();
    expect(requests[0].init?.signal?.aborted).toBe(true);
    expect(await handle.promise).toEqual({ status: 'cancelled' });
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toHaveLength(1);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });

  it('部分订阅者取消不影响其他订阅者继续共享同一请求', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader, revokeObjectURL } = loaderFrom(fetch);
    const leaving = loader.acquire('shared', THUMBNAIL_LOAD_OPTIONS);
    const staying = loader.acquire('shared', THUMBNAIL_LOAD_OPTIONS);
    leaving.release();

    expect(await leaving.promise).toEqual({ status: 'cancelled' });
    expect(requests[0].init?.signal?.aborted).toBe(false);
    requests[0].resolve(okResponse());
    await flush();
    expect(await staying.promise).toEqual({ status: 'loaded', url: 'blob:test-1' });
    expect(revokeObjectURL).not.toHaveBeenCalled();
    staying.release();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-1');
  });

  it('排队中的请求释放后不再发起 fetch', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch, { maxConcurrent: 1, reservedCriticalSlots: 0 });
    const running = loader.acquire('a', THUMBNAIL_LOAD_OPTIONS);
    const queued = loader.acquire('b', THUMBNAIL_LOAD_OPTIONS);
    expect(requests.map((request) => request.url)).toEqual(['a']);

    queued.release();
    expect(await queued.promise).toEqual({ status: 'cancelled' });
    requests[0].resolve(okResponse());
    await flush();
    await running.promise;
    expect(requests.map((request) => request.url)).toEqual(['a']);
  });

  it('预热等同一轮可见请求先入队，取消的预热不会发出，保留原图槽位', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch, { maxConcurrent: 4 });
    const removed = loader.acquire('removed', { priority: 'low' });
    const warm = loader.acquire('warm', { priority: 'low' });
    const waiting = loader.acquire('waiting', { priority: 'low' });
    expect(requests).toHaveLength(0);
    const first = loader.acquire('first');
    const second = loader.acquire('second');
    removed.release();
    expect(requests.map((r) => r.url)).toEqual(['first', 'second']);
    await flush();
    expect(requests.map((r) => r.url)).toEqual(['first', 'second', 'warm']);
    const original = loader.acquire('original', ORIGINAL_LOAD_OPTIONS);
    expect(requests.map((r) => r.url)).toEqual(['first', 'second', 'warm', 'original']);
    for (const handle of [first, second, warm, waiting, original]) handle.release();
  });

  it('共享预热的优先级跟随最高订阅者，进入视口提前出队，下载中降级不重启', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch, { maxConcurrent: 1 });
    const blocker = loader.acquire('blocker');
    const other = loader.acquire('other', { priority: 'low' });
    const released = loader.acquire('other', { priority: 'high' });
    const warm = loader.acquire('warm', { priority: 'low' });
    const visible = loader.acquire('warm', { priority: 'low' });
    released.release();
    released.setPriority('critical');
    visible.setPriority('normal');
    requests[0].resolve(okResponse());
    await flush();
    expect(requests.map((r) => r.url)).toEqual(['blocker', 'warm']);
    visible.setPriority('low');
    expect(requests[1].init?.signal?.aborted).toBe(false);
    requests[1].resolve(okResponse());
    await flush();
    expect(await visible.promise).toEqual(await warm.promise);
    expect(requests.map((r) => r.url)).toEqual(['blocker', 'warm', 'other']);
    for (const handle of [blocker, warm, visible, other]) handle.release();
  });

  it('普通/预览缩略图不能占满为原图保留的槽位，原图插入后立即出图', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch, { maxConcurrent: 3, reservedCriticalSlots: 1 });
    const first = loader.acquire('thumb-a', THUMBNAIL_LOAD_OPTIONS);
    const second = loader.acquire('thumb-b', THUMBNAIL_LOAD_OPTIONS);
    // 非 critical 任务上限 = 3 - 1 = 2，前两个缩略图占满。
    expect(requests.map((request) => request.url)).toEqual(['thumb-a', 'thumb-b']);

    const previewThumb = loader.acquire('preview-thumb', { ...THUMBNAIL_LOAD_OPTIONS, priority: 'high' });
    // 预览邻页缩略图（high）排在队列里，不能占用原图保留的 critical 槽位。
    expect(requests.map((request) => request.url)).toEqual(['thumb-a', 'thumb-b']);
    const original = loader.acquire('original', ORIGINAL_LOAD_OPTIONS);
    expect(requests.map((request) => request.url)).toEqual(['thumb-a', 'thumb-b', 'original']);

    requests[0].resolve(okResponse());
    await flush();
    // 空出的非 critical 槽位优先给预览邻页缩略图（high），而不是继续排队的普通缩略图。
    expect(requests.map((request) => request.url)).toEqual(['thumb-a', 'thumb-b', 'original', 'preview-thumb']);
    await first.promise;

    requests[1].resolve(okResponse());
    await flush();
    requests[2].resolve(okResponse());
    await flush();
    requests[3].resolve(okResponse());
    await flush();
    await Promise.all([original.promise, previewThumb.promise, second.promise]);
    expect(requests).toHaveLength(4);
  });

  it('排队按优先级出队，同级 FIFO', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch, { maxConcurrent: 1, reservedCriticalSlots: 0 });
    const first = loader.acquire('a');
    const normal = loader.acquire('b', { priority: 'normal' });
    const high = loader.acquire('c', { priority: 'high' });
    const critical1 = loader.acquire('d', { priority: 'critical' });
    const critical2 = loader.acquire('e', { priority: 'critical' });
    expect(requests.map((request) => request.url)).toEqual(['a']);

    requests[0].resolve(okResponse());
    await flush();
    expect(requests.map((request) => request.url)).toEqual(['a', 'd']);
    requests[1].resolve(okResponse());
    await flush();
    expect(requests.map((request) => request.url)).toEqual(['a', 'd', 'e']);
    requests[2].resolve(okResponse());
    await flush();
    expect(requests.map((request) => request.url)).toEqual(['a', 'd', 'e', 'c']);
    requests[3].resolve(okResponse());
    await flush();
    expect(requests.map((request) => request.url)).toEqual(['a', 'd', 'e', 'c', 'b']);
    requests[4].resolve(okResponse());
    await flush();
    await Promise.all([first.promise, normal.promise, high.promise, critical1.promise, critical2.promise]);
  });

  it('默认总并发上限 6：普通缩略图最多占 5 槽，原图可立即使用保留槽位', () => {
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch);
    const thumbs = Array.from({ length: 7 }, (_, i) => loader.acquire(`thumb-${i}`, THUMBNAIL_LOAD_OPTIONS));
    expect(requests.map((request) => request.url)).toEqual(['thumb-0', 'thumb-1', 'thumb-2', 'thumb-3', 'thumb-4']);

    const original = loader.acquire('original', ORIGINAL_LOAD_OPTIONS);
    expect(requests).toHaveLength(6);
    const secondOriginal = loader.acquire('original-2', ORIGINAL_LOAD_OPTIONS);
    expect(requests).toHaveLength(6);

    for (const handle of [...thumbs, original, secondOriginal]) handle.release();
  });

  it('失败按指数退避重试，退避等待不占并发槽', async () => {
    vi.useFakeTimers();
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch, { maxConcurrent: 1, reservedCriticalSlots: 0 });
    const retrying = loader.acquire('thumb', { priority: 'normal', retries: 2, retryDelayMs: 100, retryNotFound: true });
    const other = loader.acquire('other');
    expect(requests.map((request) => request.url)).toEqual(['thumb']);

    // 第一次 404：进入退避等待，槽位立刻让给排队的其他图片。
    requests[0].resolve(statusResponse(404));
    await flush();
    expect(requests.map((request) => request.url)).toEqual(['thumb', 'other']);
    requests[1].resolve(okResponse());
    await flush();
    await other.promise;

    await vi.advanceTimersByTimeAsync(99);
    expect(requests.map((request) => request.url)).toEqual(['thumb', 'other']);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(requests.map((request) => request.url)).toEqual(['thumb', 'other', 'thumb']);

    // 第二次 404：退避翻倍到 200ms。
    requests[2].resolve(statusResponse(404));
    await flush();
    await vi.advanceTimersByTimeAsync(199);
    expect(requests).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(requests.map((request) => request.url)).toEqual(['thumb', 'other', 'thumb', 'thumb']);
    expect(requests.every((request) => request.init?.cache === 'default')).toBe(true);

    requests[3].resolve(okResponse());
    await flush();
    expect(await retrying.promise).toEqual({ status: 'loaded', url: 'blob:test-2' });
  });

  it('退避等待期间取消：清除计时器，不再重试也不报错', async () => {
    vi.useFakeTimers();
    const { fetch, requests } = fakeFetch();
    const { loader, revokeObjectURL } = loaderFrom(fetch);
    const handle = loader.acquire('thumb', { retries: 3, retryDelayMs: 100, retryNotFound: true });
    requests[0].resolve(statusResponse(404));
    await flush();
    expect(requests).toHaveLength(1);

    handle.release();
    expect(await handle.promise).toEqual({ status: 'cancelled' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toHaveLength(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });

  it('共享的 404 退避可被更新提前唤醒一次，旧计时器不重发，重试预算保持不变', async () => {
    vi.useFakeTimers();
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch);
    const options = { retryNotFound: true, retries: 2, retryDelayMs: 100 };
    const first = loader.acquire('thumb', options);
    const second = loader.acquire('thumb', options);
    requests[0].resolve(statusResponse(404));
    await flush();
    first.wakeNotFound();
    second.wakeNotFound();
    expect(requests).toHaveLength(2);
    requests[1].resolve(statusResponse(404));
    await flush();
    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(2);
    first.release();
    first.wakeNotFound();
    expect(requests).toHaveLength(2);
    second.wakeNotFound();
    expect(requests).toHaveLength(3);
    requests[2].resolve(statusResponse(404));
    await expect(second.promise).rejects.toMatchObject({ status: 404 });
    second.wakeNotFound();
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toHaveLength(3);
  });

  it('非 404 的退避不受素材更新影响，取消后也不能提前重试', async () => {
    vi.useFakeTimers();
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch);
    const handle = loader.acquire('thumb', THUMBNAIL_LOAD_OPTIONS);
    requests[0].resolve(statusResponse(503));
    await flush();
    handle.wakeNotFound();
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    requests[1].resolve(statusResponse(404));
    await flush();
    handle.release();
    handle.wakeNotFound();
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests).toHaveLength(2);
    expect(await handle.promise).toEqual({ status: 'cancelled' });
  });

  it('拒绝带 Content-Range 的 200 和零字节图片', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader, createObjectURL } = loaderFrom(fetch);
    for (const response of [new Response('abc', { headers: { 'Content-Range': 'bytes 0-2/6' } }), new Response('')]) {
      const image = loader.acquire('invalid', THUMBNAIL_LOAD_OPTIONS);
      requests.at(-1)!.resolve(response);
      await expect(image.promise).rejects.toMatchObject({ status: 200 });
    }
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('没有请求分段时，206 不得用于预览或生成共享 ObjectURL', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader, createObjectURL } = loaderFrom(fetch);
    const image = loader.acquire('partial', ORIGINAL_LOAD_OPTIONS);
    requests[0].resolve(new Response('image', { status: 206 }));
    await expect(image.promise).rejects.toMatchObject({ status: 206 });
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it('不可重试错误直接失败：403 不重试，原图 404 也不重试', async () => {
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch);
    const locked = loader.acquire('locked', THUMBNAIL_LOAD_OPTIONS);
    requests[0].resolve(statusResponse(403));
    await flush();
    await expect(locked.promise).rejects.toMatchObject({ name: 'ImageLoadError', status: 403 });
    expect(requests).toHaveLength(1);

    const missing = loader.acquire('missing', ORIGINAL_LOAD_OPTIONS);
    requests[1].resolve(statusResponse(404));
    await flush();
    await expect(missing.promise).rejects.toMatchObject({ status: 404 });
    expect(requests).toHaveLength(2);
  });

  it('重试耗尽后以最后一次错误失败并清理条目', async () => {
    vi.useFakeTimers();
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch);
    const handle = loader.acquire('thumb', { retries: 1, retryDelayMs: 100, retryNotFound: true });
    requests[0].resolve(statusResponse(404));
    await flush();
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(requests).toHaveLength(2);
    requests[1].resolve(statusResponse(404));
    await flush();
    await expect(handle.promise).rejects.toMatchObject({ status: 404 });

    // 已失败的条目已移除：再次请求重新发起 fetch（由浏览器 HTTP 缓存复用）。
    handle.release();
    const again = loader.acquire('thumb', THUMBNAIL_LOAD_OPTIONS);
    expect(requests).toHaveLength(3);
    requests[2].resolve(okResponse());
    await flush();
    expect(await again.promise).toEqual({ status: 'loaded', url: 'blob:test-1' });
    again.release();
  });

  it('网络错误按可重试处理，重试成功后可恢复', async () => {
    vi.useFakeTimers();
    const { fetch, requests } = fakeFetch();
    const { loader } = loaderFrom(fetch);
    const handle = loader.acquire('flaky', { retries: 1, retryDelayMs: 50 });
    requests[0].reject(new TypeError('Failed to fetch'));
    await flush();
    await vi.advanceTimersByTimeAsync(50);
    await flush();
    expect(requests).toHaveLength(2);
    requests[1].resolve(okResponse());
    await flush();
    expect(await handle.promise).toEqual({ status: 'loaded', url: 'blob:test-1' });
    handle.release();
  });
});
