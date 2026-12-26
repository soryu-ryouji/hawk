// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { nextTick } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { useLibraryStore } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { api } from '@/shared/api/endpoints';
import { ApiError } from '@/shared/api/client';
import LockScreen from './LockScreen.vue';

enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());

function open() {
  const pinia = createPinia();
  const library = useLibraryStore(pinia);
  library.setLockedView({ dimension: 'folder', name: '素材/私人' });
  const taxonomy = useTaxonomyStore(pinia);
  const screen = mount(LockScreen, { global: { plugins: [pinia] }, attachTo: document.body });
  return { screen, library, taxonomy, input: screen.get('input') };
}

describe('LockScreen', () => {
  it('进入即聚焦，显隐不提交，窗口失焦和切换同名目录都恢复遮盖', async () => {
    const { screen, input, library } = open();
    expect(document.activeElement).toBe(input.element);
    expect(screen.get('h2').text()).toBe('私人');
    expect(screen.get('button[type="submit"]').text()).toBe('解锁全库');
    await input.setValue('secret');
    await screen.get('button[aria-label="显示内容锁密码"]').trigger('click');
    expect(input.element.type).toBe('text');
    window.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(input.element.type).toBe('password');
    await screen.get('button[aria-label="显示内容锁密码"]').trigger('click');
    library.setLockedView({ dimension: 'folder', name: '其他/私人' });
    await nextTick();
    expect(screen.get('input').element.value).toBe('');
    expect(screen.get('input').element.type).toBe('password');
  });

  it('密码错误在输入旁提示，选中原密码便于重试，避免重复弹 toast', async () => {
    const { screen, input, library } = open();
    const unlock = vi.spyOn(api, 'lockUnlock').mockRejectedValue(new ApiError('UNAUTHORIZED', '密码错误', 401));
    await input.setValue('   ');
    await input.trigger('keydown', { key: 'Enter' });
    expect(unlock).not.toHaveBeenCalled();
    await input.setValue('wrong');
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(unlock).toHaveBeenCalledExactlyOnceWith('folder', '素材/私人', 'wrong');
    expect(screen.get('[role="alert"]').text()).toBe('密码错误');
    expect(library.toast).toBeNull();
    expect(input.element.selectionEnd).toBe(5);
    expect(input.element.selectionStart).toBe(0);
    await input.setValue('retry');
    expect(screen.find('[role="alert"]').exists()).toBe(false);
  });

  it('等待解锁时禁止重复提交，成功后清空密码', async () => {
    const { screen, input, taxonomy } = open();
    let finish!: (ok: boolean) => void;
    const unlock = vi.spyOn(taxonomy, 'unlock').mockReturnValue(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    );
    await input.setValue('secret');
    await screen.get('button[type="submit"]').trigger('click');
    await input.trigger('keydown', { key: 'Enter' });
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(input.element.readOnly).toBe(true);
    finish(true);
    await flushPromises();
    expect(input.element.value).toBe('');
  });
});
