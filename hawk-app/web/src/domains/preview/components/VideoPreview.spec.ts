// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '@/shared/lib/persist';

const apiMocks = vi.hoisted(() => ({
  fileUrl: vi.fn((id: string, path: string) => `file-${id}-${path}`),
  thumbnailUrl: vi.fn((id: string, size: number) => `poster-${id}-${size}`),
}));
const shellMocks = vi.hoisted(() => ({
  lost: null as null | (() => void),
  restarting: null as null | (() => void),
  stopLost: vi.fn(),
  stopRestarting: vi.fn(),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: apiMocks }));
vi.mock('@/shared/lib/platform', () => ({
  shell: {
    onConnectionLost: (cb: () => void) => {
      shellMocks.lost = cb;
      return shellMocks.stopLost;
    },
    onServerRestarting: (cb: () => void) => {
      shellMocks.restarting = cb;
      return shellMocks.stopRestarting;
    },
  },
}));

import VideoPreview from './VideoPreview.vue';

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  shellMocks.lost = null;
  shellMocks.restarting = null;
  shellMocks.stopLost.mockClear();
  shellMocks.stopRestarting.mockClear();
  localStorage.removeItem(STORAGE_KEYS.videoLoop);
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(STORAGE_KEYS.videoLoop);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

function mountVideo() {
  return mount(VideoPreview, { props: { id: 'hash', path: '视频/片段.mp4', name: '片段' }, attachTo: document.body });
}

describe('视频播放生命周期', () => {
  it('打开预览即自动开始播放', async () => {
    const wrapper = mountVideo();
    await flushPromises();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
    expect(wrapper.get('video').element.muted).toBe(false);
    wrapper.unmount();
  });

  it('浏览器拒绝有声自动播放时静音开始，不产生未处理错误', async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError')).mockResolvedValueOnce(undefined);
    const wrapper = mountVideo();
    await flushPromises();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
    expect(wrapper.get('video').element.muted).toBe(true);
    wrapper.unmount();
  });

  it('方向键自行 seek 和调节音量，阻止原生进度条进入键盘高亮状态', async () => {
    const wrapper = mountVideo();
    const el = wrapper.get('video').element as HTMLVideoElement;
    let currentTime = 20;
    Object.defineProperty(el, 'duration', { configurable: true, value: 100 });
    Object.defineProperty(el, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
      },
    });
    el.volume = 0.5;

    await wrapper.get('video').trigger('keydown', { key: 'ArrowRight' });
    expect(currentTime).toBe(25);
    await wrapper.get('video').trigger('keydown', { key: 'ArrowLeft' });
    expect(currentTime).toBe(20);
    await wrapper.get('video').trigger('keydown', { key: 'ArrowDown' });
    expect(el.volume).toBeCloseTo(0.45);
    await wrapper.get('video').trigger('keydown', { key: 'ArrowUp' });
    expect(el.volume).toBeCloseTo(0.5);

    const event = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(currentTime).toBe(25);
    wrapper.unmount();
  });

  it('原生播放使用 path 与海报，断线暂停并释放，卸载退订', () => {
    const wrapper = mountVideo();
    const video = wrapper.get('video');
    expect(video.attributes('src')).toBe('file-hash-视频/片段.mp4');
    expect(video.attributes('poster')).toBe('poster-hash-1024');
    expect(video.attributes('controls')).toBeUndefined();
    expect(video.attributes('playsinline')).toBeDefined();
    expect(video.attributes('preload')).toBe('metadata');
    expect(apiMocks.fileUrl).toHaveBeenCalledWith('hash', '视频/片段.mp4');
    expect(wrapper.find('.video-controls').exists()).toBe(true);
    expect(wrapper.find('.video-volume-slider').exists()).toBe(true);

    shellMocks.lost!();
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalled();
    expect(video.element.hasAttribute('src')).toBe(false);
    expect(wrapper.emitted('state')).toEqual([['error']]);
    wrapper.unmount();
    expect(shellMocks.stopLost).toHaveBeenCalledOnce();
    expect(shellMocks.stopRestarting).toHaveBeenCalledOnce();
  });

  it('进入后台只暂停，返回前台前仍保留当前媒体位置', () => {
    const wrapper = mountVideo();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce();
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    expect(wrapper.get('video').attributes('src')).toBe('file-hash-视频/片段.mp4');
    wrapper.unmount();
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledOnce();
  });

  it('原生媒体错误同样释放连接并上报明确错误态', async () => {
    const wrapper = mountVideo();
    const video = wrapper.get('video');
    await video.trigger('error');
    expect(video.element.hasAttribute('src')).toBe(false);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce();
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledOnce();
    expect(wrapper.emitted('state')).toEqual([['error']]);
    wrapper.unmount();
  });

  it('自定义控制栏驱动播放状态、进度和固定内联音量', async () => {
    const wrapper = mountVideo();
    const el = wrapper.get('video').element as HTMLVideoElement;
    let currentTime = 0;
    let paused = true;
    Object.defineProperty(el, 'duration', { configurable: true, value: 100 });
    Object.defineProperty(el, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
      },
    });
    Object.defineProperty(el, 'paused', { configurable: true, get: () => paused });
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(async () => {
      paused = false;
    });
    vi.mocked(HTMLMediaElement.prototype.pause).mockImplementation(() => {
      paused = true;
    });
    // 挂载时自动播放已成功；同步媒体实际暂停态以匹配 UI 状态。
    paused = false;

    await wrapper.get('video').trigger('loadedmetadata');
    expect(wrapper.get('.video-time').text()).toBe('0:00 / 1:40');

    expect(wrapper.find('button[aria-label="暂停"]').exists()).toBe(true);
    await wrapper.get('button[aria-label="暂停"]').trigger('click');
    expect(paused).toBe(true);
    expect(wrapper.find('button[aria-label="播放"]').exists()).toBe(true);
    await wrapper.get('button[aria-label="播放"]').trigger('click');
    await flushPromises();
    expect(paused).toBe(false);
    expect(el.play).toHaveBeenCalled();

    const seek = wrapper.get('.video-seek').element as HTMLInputElement;
    seek.value = '25000';
    seek.dispatchEvent(new Event('input', { bubbles: true }));
    await wrapper.get('video').trigger('timeupdate');
    expect(currentTime).toBe(25);
    expect(wrapper.get('.video-time').text()).toBe('0:25 / 1:40');

    const volumeSlider = wrapper.get('.video-volume-slider').element as HTMLInputElement;
    volumeSlider.value = '0.35';
    volumeSlider.dispatchEvent(new Event('input', { bubbles: true }));
    expect(el.volume).toBeCloseTo(0.35);
    expect(el.muted).toBe(false);
    await wrapper.get('button[aria-label="静音"]').trigger('click');
    expect(el.muted).toBe(true);
    await wrapper.get('button[aria-label="取消静音"]').trigger('click');
    expect(el.muted).toBe(false);
    expect(el.volume).toBeCloseTo(0.35);
    wrapper.unmount();
  });

  it('控制栏循环开关作用于视频并持久化到下一个视频', async () => {
    const first = mountVideo();
    const firstVideo = first.get('video').element as HTMLVideoElement;
    expect(firstVideo.loop).toBe(false);
    expect(first.get('button[aria-label="循环播放"]').attributes('aria-pressed')).toBe('false');

    await first.get('button[aria-label="循环播放"]').trigger('click');
    expect(firstVideo.loop).toBe(true);
    expect(first.get('button[aria-label="关闭循环播放"]').attributes('aria-pressed')).toBe('true');
    expect(first.get('button[aria-label="关闭循环播放"]').classes()).toContain('active');
    expect(localStorage.getItem(STORAGE_KEYS.videoLoop)).toBe('1');
    first.unmount();

    const second = mountVideo();
    const secondVideo = second.get('video').element as HTMLVideoElement;
    expect(secondVideo.loop).toBe(true);
    expect(second.get('button[aria-label="关闭循环播放"]').attributes('aria-pressed')).toBe('true');
    await second.get('button[aria-label="关闭循环播放"]').trigger('click');
    expect(secondVideo.loop).toBe(false);
    expect(localStorage.getItem(STORAGE_KEYS.videoLoop)).toBe('0');
    second.unmount();
  });

  it('播放中无操作自动隐藏控制栏，活动、悬停和暂停会恢复', async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountVideo();
      await vi.advanceTimersByTimeAsync(0);
      const controls = () => wrapper.get('.video-controls');
      expect(controls().classes()).not.toContain('controls-hidden');

      await vi.advanceTimersByTimeAsync(2499);
      await wrapper.vm.$nextTick();
      expect(controls().classes()).not.toContain('controls-hidden');
      await vi.advanceTimersByTimeAsync(1);
      await wrapper.vm.$nextTick();
      expect(controls().classes()).toContain('controls-hidden');

      await wrapper.get('.video-shell').trigger('pointermove');
      expect(controls().classes()).not.toContain('controls-hidden');
      await controls().trigger('pointerenter');
      await vi.advanceTimersByTimeAsync(10_000);
      await wrapper.vm.$nextTick();
      expect(controls().classes()).not.toContain('controls-hidden');

      await controls().trigger('pointerleave');
      await vi.advanceTimersByTimeAsync(2500);
      await wrapper.vm.$nextTick();
      expect(controls().classes()).toContain('controls-hidden');
      await wrapper.get('video').trigger('pause');
      expect(controls().classes()).not.toContain('controls-hidden');
      await vi.advanceTimersByTimeAsync(10_000);
      await wrapper.vm.$nextTick();
      expect(controls().classes()).not.toContain('controls-hidden');
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
