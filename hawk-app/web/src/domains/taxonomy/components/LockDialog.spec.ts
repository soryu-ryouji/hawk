// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { DOMWrapper, enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { api } from '@/shared/api/endpoints';
import { ApiError } from '@/shared/api/client';
import LockDialog from './LockDialog.vue';

// jsdom 没有实现原生 dialog 的开启与关闭。
Object.assign(HTMLDialogElement.prototype, {
  showModal(this: HTMLDialogElement) {
    this.open = true;
  },
  close(this: HTMLDialogElement) {
    this.open = false;
  },
});
enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());

function open(mode: 'set' | 'change' | 'remove', hasLocks = mode !== 'set') {
  const pinia = createPinia();
  const taxonomy = useTaxonomyStore(pinia);
  if (hasLocks) taxonomy.locks.tags = ['已锁定'];
  const dialog = mount(LockDialog, {
    global: { plugins: [pinia] },
    props: { mode, dimension: 'folder', name: '素材/私人' },
    attachTo: document.body,
  });
  const body = new DOMWrapper(document.body);
  return { dialog, body, taxonomy, fields: body.findAll('input'), submit: body.get('button[type="submit"]') };
}

describe('LockDialog', () => {
  it('首次设锁需要确认，按钮和回车都校验，保留密码首尾空格', async () => {
    const { dialog, body, taxonomy, fields, submit } = open('set');
    const save = vi.spyOn(taxonomy, 'lockSet').mockResolvedValue(true);
    expect(fields).toHaveLength(2);
    expect(document.activeElement).toBe(fields[0].element);
    await fields[0].setValue(' 新密码 ');
    await fields[0].trigger('keydown', { key: 'Enter' });
    expect(document.activeElement).toBe(fields[1].element);
    expect(submit.attributes('disabled')).toBeDefined();
    await fields[1].setValue('新密码');
    await submit.trigger('click');
    expect(body.get('[role="alert"]').text()).toContain('不一致');
    await fields[1].trigger('keydown', { key: 'Enter' });
    expect(save).not.toHaveBeenCalled();
    await fields[1].setValue(' 新密码 ');
    expect(body.find('[role="alert"]').exists()).toBe(false);
    await fields[1].trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(save).toHaveBeenCalledExactlyOnceWith('folder', '素材/私人', ' 新密码 ', undefined, expect.any(Function));
    expect(dialog.emitted('close')).toHaveLength(1);
  });

  it('改密先聚焦当前密码，回车无法绕过空白旧密码和新密码确认', async () => {
    const { dialog, taxonomy, fields, submit } = open('change');
    const save = vi.spyOn(taxonomy, 'lockSet').mockResolvedValue(true);
    expect(document.activeElement).toBe(fields[0].element);
    expect(fields[0].attributes('autocomplete')).toBe('current-password');
    await fields[0].setValue('   ');
    await fields[1].setValue('new');
    await fields[2].setValue('new');
    await fields[2].trigger('keydown', { key: 'Enter' });
    expect(submit.attributes('disabled')).toBeDefined();
    await fields[0].setValue('old');
    await fields[2].setValue('wrong');
    await fields[0].trigger('keydown', { key: 'Enter' });
    expect(save).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(fields[2].element);
    await fields[2].setValue('new');
    await submit.trigger('click');
    await flushPromises();
    expect(save).toHaveBeenCalledExactlyOnceWith('folder', '素材/私人', 'new', 'old', expect.any(Function));
    expect(dialog.emitted('close')).toHaveLength(1);
  });

  it('追加锁只需当前密码，失败后在输入旁显示原因并允许重试', async () => {
    const { dialog, body, fields, submit } = open('set', true);
    const save = vi.spyOn(api, 'lockSet').mockRejectedValue(new ApiError('THROTTLED', '请稍后再试', 429));
    expect(fields).toHaveLength(1);
    await fields[0].setValue('old');
    await submit.trigger('click');
    await flushPromises();
    expect(save).toHaveBeenCalledExactlyOnceWith('folder', '素材/私人', 'old', undefined);
    expect(body.get('[role="alert"]').text()).toBe('请稍后再试');
    expect(dialog.emitted('close')).toBeUndefined();
    expect(submit.attributes('disabled')).toBeUndefined();
  });

  it('移除锁只需当前密码，Esc 从显隐按钮取消', async () => {
    const { dialog, body, taxonomy, fields } = open('remove');
    const remove = vi.spyOn(taxonomy, 'lockRemove').mockResolvedValue(false);
    expect(fields).toHaveLength(1);
    await fields[0].setValue('old');
    await fields[0].trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(remove).toHaveBeenCalledExactlyOnceWith('folder', '素材/私人', 'old', expect.any(Function));
    await body.get('button[aria-label="显示当前密码"]').trigger('keydown', { key: 'Escape' });
    expect(dialog.emitted('close')).toHaveLength(1);
  });
});
