// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { DOMWrapper, mount, type VueWrapper } from '@vue/test-utils';
import LanConnectDialog from './LanConnectDialog.vue';

let wrapper: VueWrapper | null = null;

function mountDialog() {
  wrapper = mount(LanConnectDialog, { attachTo: document.body });
  return wrapper;
}

function fields(): DOMWrapper<HTMLInputElement>[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>('.dialog input')).map((element) => new DOMWrapper(element));
}

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = '';
  document.body.classList.remove('dialog-open');
});

describe('LanConnectDialog', () => {
  it('打开聚焦地址；地址 Enter 只前进到密钥，不提交', async () => {
    const dialog = mountDialog();
    const inputs = fields();
    expect(document.activeElement).toBe(inputs[0].element);

    await inputs[0].setValue('192.168.1.8:27375');
    await inputs[0].trigger('keydown', { key: 'Enter' });

    expect(document.activeElement).toBe(inputs[1].element);
    expect(dialog.emitted('connect')).toBeUndefined();
  });

  it('空地址 Enter 不前进；密钥 Enter 去除首尾空白并只提交一次', async () => {
    const dialog = mountDialog();
    const inputs = fields();

    await inputs[0].trigger('keydown', { key: 'Enter' });
    expect(document.activeElement).toBe(inputs[0].element);

    await inputs[0].setValue('  192.168.1.8:27375  ');
    await inputs[1].setValue('  hk-secret  ');
    await inputs[1].trigger('keydown', { key: 'Enter' });
    await inputs[1].trigger('keydown', { key: 'Enter' });

    expect(dialog.emitted('connect')).toEqual([[{ url: '192.168.1.8:27375', accessKey: 'hk-secret' }]]);
  });

  it('空密钥 Enter 和 Esc 分别被拦截与取消', async () => {
    const dialog = mountDialog();
    const inputs = fields();
    await inputs[0].setValue('192.168.1.8:27375');
    await inputs[1].trigger('keydown', { key: 'Enter' });
    expect(dialog.emitted('connect')).toBeUndefined();

    await new DOMWrapper(document.querySelector('.dialog')!).trigger('keydown', { key: 'Escape' });
    expect(dialog.emitted('cancel')).toHaveLength(1);
  });
});
