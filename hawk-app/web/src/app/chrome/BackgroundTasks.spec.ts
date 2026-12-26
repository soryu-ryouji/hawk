// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import { useLibraryStore } from '@/domains/library';
import BackgroundTasks from './BackgroundTasks.vue';

it('短任务静默，持续进度不重置等待时间，扫描结束后只保留缩略图进度', async () => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  const store = useLibraryStore();
  const wrapper = mount(BackgroundTasks);
  try {
    const thumb = (pending: number) => store.events.onTaskProgress({ task: 'thumbnail', pending, active: 0, active_resources: [] });
    thumb(1);
    await vi.advanceTimersByTimeAsync(500);
    thumb(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(wrapper.find('.background-progress').exists()).toBe(false);
    thumb(27);
    store.events.onTaskProgress({ task: 'index', active: 1, pending: 0, phase: 'hash', processed: 60, total: 100, active_resources: [] });
    await vi.advanceTimersByTimeAsync(500);
    thumb(26);
    expect(wrapper.find('.background-progress').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(350);
    expect(wrapper.get('.index-progress .bar').attributes('style')).toContain('60%');
    store.events.onTaskProgress({ task: 'index', active: 0, pending: 0, active_resources: [] });
    await nextTick();
    expect(wrapper.find('.index-progress').exists()).toBe(false);
    expect(wrapper.get('.thumbnail-progress').text()).toContain('剩余 26');
    thumb(0);
    await nextTick();
    expect(wrapper.find('.background-progress').exists()).toBe(false);
  } finally {
    wrapper.unmount();
    vi.useRealTimers();
  }
});
