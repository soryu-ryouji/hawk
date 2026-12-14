// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { DOMWrapper, enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { useLibraryStore } from '@/domains/library';
import { shell } from '@/shared/lib/platform';
import SettingsDialog from './SettingsDialog.vue';

vi.mock(import('@/shared/lib/platform'), async (original) => ({
  ...(await original()),
  hasShell: true,
}));

enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());

async function openNetwork(role: 'editor' | 'admin') {
  const pinia = createPinia();
  useLibraryStore(pinia).role = role;
  mount(SettingsDialog, {
    global: {
      plugins: [pinia],
      stubs: { SettingsAppearance: true, SettingsHiding: true, SettingsStorage: true, SettingsUpdate: true },
    },
  });
  const wrapper = new DOMWrapper(document.body);
  await wrapper
    .findAll('button')
    .find((button) => button.text() === '网络')!
    .trigger('click');
  await flushPromises();
  return wrapper;
}

describe('网络设置', () => {
  it('纯远程会话可扫描设备，不加载本机设置或显示高级端口', async () => {
    const settings = vi.spyOn(shell, 'lanGetSettings').mockRejectedValue(new Error('本地服务未就绪'));
    const apiPort = vi.spyOn(shell, 'getApiPort');
    const discover = vi.spyOn(shell, 'lanDiscover');
    const wrapper = await openNetwork('editor');

    await wrapper
      .findAll('button')
      .find((button) => button.text() === '扫描局域网')!
      .trigger('click');
    expect(discover).toHaveBeenCalledOnce();
    expect(settings).not.toHaveBeenCalled();
    expect(apiPort).not.toHaveBeenCalled();
    expect(wrapper.text()).not.toContain('高级');
    expect(wrapper.text()).not.toContain('本地服务未就绪');
  });

  it('本地管理员仍可查看高级端口', async () => {
    const settings = vi.spyOn(shell, 'lanGetSettings');
    const wrapper = await openNetwork('admin');

    await wrapper
      .findAll('[role="tab"]')
      .find((tab) => tab.text() === '高级')!
      .trigger('click');
    expect(settings).toHaveBeenCalled();
    expect(wrapper.get('#settings-api-port').isVisible()).toBe(true);
    expect(wrapper.get('#settings-web-port').isVisible()).toBe(true);
    expect(wrapper.get('#settings-peer-port').isVisible()).toBe(true);
  });
});
