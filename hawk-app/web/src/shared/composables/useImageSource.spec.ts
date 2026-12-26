import { effectScope, nextTick, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { imageLoader, THUMBNAIL_LOAD_OPTIONS } from '@/shared/lib/imageLoader';
import { useImageSource } from './useImageSource';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('预热进入视口只改原订阅优先级，404 唤醒后复用已加载图片，离屏立即释放', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response('loaded'));
  vi.stubGlobal('fetch', fetch);
  const acquire = vi.spyOn(imageLoader, 'acquire');
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  const enabled = ref(true);
  const visible = ref(false);
  const scope = effectScope();
  try {
    const image = scope.run(() => useImageSource('thumb', { ...THUMBNAIL_LOAD_OPTIONS, enabled, priority: () => (visible.value ? 'normal' : 'low') }))!;
    const update = vi.spyOn(acquire.mock.results[0].value, 'setPriority');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    visible.value = true;
    await nextTick();
    expect(update).toHaveBeenCalledWith('normal');
    expect(image.loading.value).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    image.wakeNotFound();
    await vi.advanceTimersByTimeAsync(0);
    const src = image.src.value;
    expect(src).toMatch(/^blob:/);
    visible.value = false;
    await nextTick();
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(image.src.value).toBe(src);
    expect(revoke).not.toHaveBeenCalled();
    enabled.value = false;
    await nextTick();
    expect(image.src.value).toBeNull();
    expect(revoke).toHaveBeenCalledWith(src);
    image.wakeNotFound();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    scope.stop();
  }
});
