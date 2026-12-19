// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
});

afterEach(() => {
  vi.restoreAllMocks();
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
    expect(video.attributes('controls')).toBeDefined();
    expect(video.attributes('playsinline')).toBeDefined();
    expect(video.attributes('preload')).toBe('metadata');
    expect(apiMocks.fileUrl).toHaveBeenCalledWith('hash', '视频/片段.mp4');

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
});
