// @vitest-environment jsdom
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPinia } from 'pinia';
import { DOMWrapper, enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { useLibraryStore } from '@/domains/library';
import { usePreviewStore } from '@/domains/preview';
import { shell } from '@/shared/lib/platform';
import { useLanSettingsStore } from '../lanSettings';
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

describe('设置分区', () => {
  it('外观控制与网格、检查器及预览共用实时状态', async () => {
    const pinia = createPinia();
    const library = useLibraryStore(pinia);
    const preview = usePreviewStore(pinia);
    library.squareGrid = false;
    library.inspectorVisible = true;
    library.sidebarVisible = true;
    preview.setHidePreviewClose(false);
    mount(SettingsDialog, { global: { plugins: [pinia] } });
    const wrapper = new DOMWrapper(document.body);
    expect(wrapper.get('.dialog-head').text()).toBe('外观');
    await wrapper.get('.layouts button:last-child').trigger('click');
    expect(library.squareGrid).toBe(true);
    await wrapper.get('#settings-thumb-size').setValue('200');
    expect(library.thumbSize).toBe(200);
    await wrapper.get('.pref-check input').setValue(false);
    expect(library.inspectorVisible).toBe(false);
    await wrapper.get('#settings-hide-close').setValue(true);
    expect(preview.hidePreviewClose).toBe(true);
    expect(wrapper.find('.settings-dialog footer').exists()).toBe(false);
  });

  it('关闭窗口下拉框及弹出列表关联同一设置标签，键盘导航时能定位当前项', async () => {
    mount(SettingsDialog, { global: { plugins: [createPinia()] } });
    await flushPromises();
    const body = new DOMWrapper(document.body);
    const trigger = body.get('button[aria-haspopup="listbox"]');
    expect(trigger.attributes('aria-labelledby')).toBe('settings-close-action');
    expect(body.get('#settings-close-action').text()).toBe('关闭窗口时');
    expect(trigger.attributes('role')).toBe('combobox');
    // jsdom 没有布局，滚动由真实浏览器验证。
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { value: vi.fn(), configurable: true });
    onTestFinished(() => {
      if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    });
    await trigger.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    const list = body.get('[role="listbox"]');
    expect(list.attributes('aria-labelledby')).toBe('settings-close-action');
    expect(trigger.attributes('aria-controls')).toBe(list.attributes('id'));
    expect(trigger.attributes('aria-activedescendant')).toBe(list.get('[aria-selected="true"]').attributes('id'));
    await trigger.trigger('keydown', { key: 'ArrowDown' });
    const active = list.get('.option.active');
    expect(active.text()).toContain('关闭到托盘');
    expect(trigger.attributes('aria-activedescendant')).toBe(active.attributes('id'));
    await trigger.trigger('keydown', { key: 'Escape' });
    expect(trigger.attributes('aria-expanded')).toBe('false');
    expect(trigger.attributes('aria-activedescendant')).toBeUndefined();
    expect(body.find('[role="listbox"]').exists()).toBe(false);
  });

  it('开机自启动可搜索，修改失败时恢复系统确认的状态', async () => {
    vi.spyOn(shell, 'getOpenAtLogin').mockResolvedValue(true);
    const save = vi.spyOn(shell, 'setOpenAtLogin').mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('系统未允许自启动'));
    mount(SettingsDialog, { global: { plugins: [createPinia()] } });
    await flushPromises();
    const wrapper = new DOMWrapper(document.body);
    await wrapper.get('.nav input').setValue('开机自启动');
    expect(wrapper.get('.nav-item').text()).toBe('外观');
    const toggle = wrapper.get<HTMLInputElement>('#settings-open-at-login');
    expect(toggle.element.labels?.[0].textContent?.trim()).toBe('开机自启动');
    expect(toggle.element.checked).toBe(true);
    await toggle.setValue(false);
    await flushPromises();
    expect(save).toHaveBeenCalledExactlyOnceWith(false);
    expect(toggle.element.checked).toBe(false);
    await toggle.setValue(true);
    await flushPromises();
    expect(save).toHaveBeenLastCalledWith(true);
    expect(toggle.element.checked).toBe(false);
    expect(toggle.element.disabled).toBe(false);
    expect(wrapper.get('[role=alert]').text()).toContain('系统未允许自启动');
  });

  it('无法读取启动项时禁止操作并提示原因', async () => {
    vi.spyOn(shell, 'getOpenAtLogin').mockRejectedValue(new Error('拒绝访问'));
    mount(SettingsDialog, { global: { plugins: [createPinia()] } });
    await flushPromises();
    const wrapper = new DOMWrapper(document.body);
    expect(wrapper.get<HTMLInputElement>('#settings-open-at-login').element.disabled).toBe(true);
    expect(wrapper.get('[role=alert]').text()).toContain('拒绝访问');
  });

  it('按关键词进入对应网络页，标题和当前导航同步', async () => {
    const wrapper = await openNetwork('admin');
    const search = wrapper.get('.nav input');
    for (const [term, tab] of [
      ['端口', '高级'],
      ['密钥', '局域网访问'],
    ]) {
      await search.setValue(term);
      await search.trigger('keydown', { key: 'Enter' });
      expect(wrapper.get('.nav-item[aria-current="page"]').text()).toBe('网络');
      expect(wrapper.get('.dialog-head').text()).toBe('网络');
      expect(wrapper.get('[aria-selected=true]').text()).toBe(tab);
    }
  });
});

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

  it('开关立即生效，关闭失败恢复已确认的状态和地址', async () => {
    const dto = { ...(await shell.lanGetSettings()), keys: [{ id: 'device', label: '设备', created_at_ms: 1 }] };
    vi.spyOn(shell, 'lanGetSettings').mockResolvedValue(dto);
    vi.spyOn(shell, 'lanAddresses').mockResolvedValue(['192.168.0.2']);
    const save = vi
      .spyOn(shell, 'lanSaveSettings')
      .mockResolvedValueOnce({ ...dto, enabled: true, active: true, active_port: 27373 })
      .mockRejectedValueOnce(new Error('未能关闭'));
    const wrapper = await openNetwork('admin');
    expect(wrapper.find('.settings-dialog footer').exists()).toBe(false);
    const toggle = wrapper.get<HTMLInputElement>('.lan-access input[role="switch"]');
    await toggle.setValue(true);
    await flushPromises();
    expect(save).toHaveBeenCalledExactlyOnceWith({ enabled: true, port: 27372, peer_enabled: true, peer_port: 27375 });
    expect(wrapper.get('.addrs a').text()).toBe('http://192.168.0.2:27373');
    expect(wrapper.get('.advanced').text()).toContain('网站端口 27372 不可用，当前使用 27373');
    expect(wrapper.get<HTMLInputElement>('#settings-web-port').element.value).toBe('27372');
    await toggle.setValue(false);
    await flushPromises();
    expect(toggle.element.checked).toBe(true);
    expect(wrapper.get('.lan-access [role=alert]').text()).toContain('未能关闭');
    expect(wrapper.find('.addrs a').exists()).toBe(true);
  });

  it('已保存但监听失败时显示原因，隐藏不可用的地址', async () => {
    const dto = { ...(await shell.lanGetSettings()), keys: [{ id: 'device', label: '设备', created_at_ms: 1 }] };
    vi.spyOn(shell, 'lanGetSettings').mockResolvedValue(dto);
    vi.spyOn(shell, 'lanSaveSettings').mockResolvedValue({ ...dto, enabled: true, active: false, error: '端口占用' });
    const wrapper = await openNetwork('admin');
    await wrapper.get('.lan-access input[role="switch"]').setValue(true);
    await flushPromises();
    expect(wrapper.get('.lan-access [role=alert]').text()).toContain('端口占用');
    expect(wrapper.find('.addrs').exists()).toBe(false);
  });

  it('端口草稿不受密钥刷新影响，Esc 撤销、回车或失焦仅提交一次', async () => {
    const dto = await shell.lanGetSettings();
    const save = vi.spyOn(shell, 'lanSaveSettings').mockImplementation(async (body) => ({ ...dto, ...body }));
    const api = vi.spyOn(shell, 'setApiPort').mockResolvedValue(null);
    const wrapper = await openNetwork('admin');
    await wrapper.findAll('[role=tab]')[1].trigger('click');
    expect(wrapper.find('.settings-dialog footer').exists()).toBe(false);
    const web = wrapper.get<HTMLInputElement>('#settings-web-port');
    web.element.focus();
    await web.setValue('28000');
    await useLanSettingsStore().load(true);
    expect(web.element.value).toBe('28000');
    expect(useLanSettingsStore().port).toBe(27372);
    await web.trigger('keydown', { key: 'Escape' });
    expect(web.element.value).toBe('27372');
    expect(save).not.toHaveBeenCalled();
    web.element.focus();
    await web.setValue('28001');
    await web.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(save).toHaveBeenCalledExactlyOnceWith({ enabled: false, port: 28001, peer_enabled: true, peer_port: 27375 });
    expect(api).not.toHaveBeenCalled();
    const peer = wrapper.get<HTMLInputElement>('#settings-peer-port');
    peer.element.focus();
    await peer.setValue('28002');
    peer.element.blur();
    await flushPromises();
    expect(save).toHaveBeenLastCalledWith({ enabled: false, port: 28001, peer_enabled: true, peer_port: 28002 });
    const local = wrapper.get<HTMLInputElement>('#settings-api-port');
    local.element.focus();
    await local.setValue('28003');
    local.element.blur();
    await flushPromises();
    expect(api).toHaveBeenCalledExactlyOnceWith(28003);
    expect(local.element.value).toBe('28003');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('无效、冲突或写入失败的端口恢复原值', async () => {
    const save = vi.spyOn(shell, 'lanSaveSettings').mockRejectedValue(new Error('写入失败'));
    const api = vi.spyOn(shell, 'setApiPort').mockResolvedValue('不可用');
    const wrapper = await openNetwork('admin');
    await wrapper.findAll('[role=tab]')[1].trigger('click');
    const web = wrapper.get<HTMLInputElement>('#settings-web-port');
    for (const invalid of ['', '1e4', '65536', '027375', '27371']) {
      await web.setValue(invalid);
      await web.trigger('blur');
      await flushPromises();
      expect(web.element.value).toBe('27372');
      expect(wrapper.find('.advanced [role=alert]').exists()).toBe(true);
    }
    expect(save).not.toHaveBeenCalled();
    await web.setValue('28001');
    await web.trigger('blur');
    await flushPromises();
    expect(web.element.value).toBe('27372');
    expect(wrapper.get('.advanced [role=alert]').text()).toContain('写入失败');
    const local = wrapper.get<HTMLInputElement>('#settings-api-port');
    for (const invalid of ['1023', '27375', '28004']) {
      await local.setValue(invalid);
      await local.trigger('blur');
      await flushPromises();
      expect(local.element.value).toBe('27371');
    }
    expect(api).toHaveBeenCalledExactlyOnceWith(28004);
    expect(wrapper.get('.advanced [role=alert]').text()).toContain('不可用');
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
