// @vitest-environment jsdom
// 侧栏维度行组件的渲染测试：隐藏标记、右键菜单条目、v-if/v-else 链回归、删除确认框
//（FolderTreeNode 名称与重命名输入框的互斥曾因插入图标被破坏，此处固化）。
// api 层整体 mock（组件测试只关心交互分支）；stores 用真实 pinia 预置状态。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';

// jsdom 无 matchMedia；library store 浏览器端分支（useMediaQuery）需要
window.matchMedia =
  window.matchMedia ??
  ((query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }) as MediaQueryList);

const mocks = vi.hoisted(() => ({
  globalFilterSet: vi.fn(() => Promise.resolve()),
  globalFilterList: vi.fn(() => Promise.resolve({ folders: [], categories: [], tags: [] })),
  openFolder: vi.fn(() => Promise.resolve()),
  folderDelete: vi.fn(() => Promise.resolve()),
  folderList: vi.fn(() => Promise.resolve({ path: '', name: '', children: [], modification_time: 0, count: 0 })),
  categoryDelete: vi.fn(() => Promise.resolve()),
  tagDelete: vi.fn(() => Promise.resolve()),
  categoryList: vi.fn(() => Promise.resolve([])),
  tagList: vi.fn(() => Promise.resolve([])),
  libraryCounts: vi.fn(() => Promise.resolve({ all: 0, root: 0, trash: 0, untagged: 0, uncategorized: 0 })),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: mocks }));
// Electron 壳分支：hasShell 置真，openFolder 用 spy 断言（其余方法 no-op）
vi.mock('@/shared/lib/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/lib/platform')>();
  return { ...actual, hasShell: true, shell: { ...actual.shell, openFolder: mocks.openFolder } };
});
const { globalFilterSet } = mocks;

import FolderTreeNode from './FolderTreeNode.vue';
import FolderTreePicker from './FolderTreePicker.vue';
import TaxonomyRow from './TaxonomyRow.vue';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { clearUnlockTicket, setUnlockTicket } from '@/shared/api/client';
import { useLibraryStore } from '@/domains/library';
import { useTaxonomyStore } from '@/domains/taxonomy';
import type { FolderNode } from '@/shared/types';

function makeNode(overrides?: Partial<FolderNode>): FolderNode {
  return { path: '素材堆', name: '素材堆', children: [], modification_time: 0, count: 3, ...overrides };
}

/** 打开右键菜单并返回菜单项（模块级单例，直接读 state） */
async function openMenu(wrapper: ReturnType<typeof mount>, selector: string) {
  await wrapper.find(selector).trigger('contextmenu');
  return useContextMenu().state.items.filter((i) => !i.separator);
}

/** 确认框按钮（ConfirmDialog 传送到 body） */
function dialogButton(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent?.trim() === text);
  expect(found, `确认框按钮 ${text}`).toBeDefined();
  return found!;
}

function cleanupDom() {
  document.body.innerHTML = '';
}

beforeEach(() => {
  setActivePinia(createPinia());
  // 菜单为模块级单例：重置 items，避免上一用例残留污染断言
  useContextMenu().open([], new MouseEvent('contextmenu'));
  useContextMenu().close();
  globalFilterSet.mockClear();
  mocks.globalFilterList.mockClear();
  mocks.folderDelete.mockClear();
  mocks.folderList.mockClear();
  mocks.categoryDelete.mockClear();
  mocks.tagDelete.mockClear();
  mocks.categoryList.mockClear();
  mocks.tagList.mockClear();
  mocks.libraryCounts.mockClear();
});

afterEach(() => {
  clearUnlockTicket();
  cleanupDom();
});

describe('TaxonomyRow', () => {
  function mountRow(props: { kind: 'category' | 'tag'; name: string }) {
    return mount(TaxonomyRow, {
      props: { count: 5, active: false, dropTarget: false, ...props },
    });
  }

  it('未隐藏时不渲染隐藏标记', () => {
    const wrapper = mountRow({ kind: 'category', name: '海报' });
    expect(wrapper.find('.tax-hidden').exists()).toBe(false);
    expect(wrapper.text()).toContain('海报');
  });

  it('已隐藏时显示 eyeOff 标记', () => {
    const taxonomy = useTaxonomyStore();
    taxonomy.globalFilter = { folders: [], categories: ['海报'], tags: [] };
    const wrapper = mountRow({ kind: 'category', name: '海报' });
    expect(wrapper.find('.tax-hidden').exists()).toBe(true);
  });

  it('右键菜单按隐藏态切换文案，动作调用 globalFilterSet', async () => {
    const wrapper = mountRow({ kind: 'tag', name: '量大' });
    const items = await openMenu(wrapper, '.tax-row');
    const hide = items.find((i) => i.label === '不在全局列表显示');
    expect(hide).toBeTruthy();
    hide!.action!();
    expect(globalFilterSet).toHaveBeenCalledWith('tag', '量大', true);

    const taxonomy = useTaxonomyStore();
    taxonomy.globalFilter = { folders: [], categories: [], tags: ['量大'] };
    const items2 = await openMenu(wrapper, '.tax-row');
    expect(items2.some((i) => i.label === '恢复在全局列表显示')).toBe(true);
  });

  it.each(['tag', 'category'] as const)('锁定的 %s 不能直接删除或重命名', async (kind) => {
    useTaxonomyStore().locks = { folders: [], categories: ['海报'], tags: ['海报'] };
    const wrapper = mountRow({ kind, name: '海报' });
    const items = await openMenu(wrapper, '.tax-row');
    expect(items.map((i) => i.label)).toEqual(['解锁…', '修改锁密码…', '移除锁…']);
  });

  it('只读 viewer 不出右键菜单', async () => {
    useLibraryStore().viewerMode = true;
    const wrapper = mountRow({ kind: 'category', name: '海报' });
    const items = await openMenu(wrapper, '.tax-row');
    expect(items).toEqual([]);
  });

  it('删除分类走应用内确认框：取消不删，确认后才调用 categoryDelete', async () => {
    const wrapper = mountRow({ kind: 'category', name: '海报' });
    (await openMenu(wrapper, '.tax-row')).find((i) => i.label === '删除分类')!.action!();
    await nextTick();

    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('删除分类「海报」？');
    expect(mocks.categoryDelete).not.toHaveBeenCalled();

    dialogButton('取消').click();
    await nextTick();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.categoryDelete).not.toHaveBeenCalled();

    (await openMenu(wrapper, '.tax-row')).find((i) => i.label === '删除分类')!.action!();
    await nextTick();
    dialogButton('删除分类').click();
    await vi.waitFor(() => expect(mocks.categoryDelete).toHaveBeenCalledWith('海报'));
  });
});

describe('FolderTreeNode', () => {
  function mountNode(node: FolderNode) {
    return mount(FolderTreeNode, { props: { node, depth: 0 } });
  }

  it('非重命名态：显示名称与计数，不渲染重命名输入框（v-if/v-else 回归）', () => {
    const wrapper = mountNode(makeNode());
    expect(wrapper.find('.name').exists()).toBe(true);
    expect(wrapper.find('input.edit').exists()).toBe(false);
    expect(wrapper.find('.node-hidden').exists()).toBe(false);
  });

  it('已隐藏文件夹显示 eyeOff 标记，且仍不渲染输入框', () => {
    const taxonomy = useTaxonomyStore();
    taxonomy.globalFilter = { folders: ['素材堆'], categories: [], tags: [] };
    const wrapper = mountNode(makeNode());
    expect(wrapper.find('.node-hidden').exists()).toBe(true);
    expect(wrapper.find('input.edit').exists()).toBe(false);
  });

  it('重命名态：输入框替换名称（链的另一支）', async () => {
    const wrapper = mountNode(makeNode());
    const items = await openMenu(wrapper, '.node');
    items.find((i) => i.label === '重命名')!.action!();
    await wrapper.vm.$nextTick();
    expect(wrapper.find('input.edit').exists()).toBe(true);
    expect(wrapper.find('.name').exists()).toBe(false);
  });

  it('右键菜单隐藏项动作调用 globalFilterSet(folder, path)', async () => {
    const wrapper = mountNode(makeNode());
    const items = await openMenu(wrapper, '.node');
    const hide = items.find((i) => i.label === '不在全局列表显示');
    expect(hide).toBeTruthy();
    hide!.action!();
    expect(globalFilterSet).toHaveBeenCalledWith('folder', '素材堆', true);
  });

  it('父锁未解锁时不提供文件管理器入口，票据增删时菜单同步更新', async () => {
    useTaxonomyStore().locks.folders = ['私密'];
    const wrapper = mountNode(makeNode({ path: '私密/子目录' }));
    const labels = async () => (await openMenu(wrapper, '.node')).map((i) => i.label);
    expect(await labels()).toEqual(['解锁…', '修改锁密码…', '移除锁…']);
    setUnlockTicket('token');
    expect(await labels()).toContain('锁定回去');
    expect((await labels()).some((label) => label.includes('中打开'))).toBe(true);
    clearUnlockTicket();
    expect((await labels()).some((label) => label.includes('中打开'))).toBe(false);
  });

  it('右键菜单含「在文件管理器中打开」，动作调用 shell.openFolder', async () => {
    const wrapper = mountNode(makeNode());
    const items = await openMenu(wrapper, '.node');
    const open = items.find((i) => i.label.includes('中打开'));
    expect(open).toBeTruthy();
    open!.action!();
    expect(mocks.openFolder).toHaveBeenCalledWith('素材堆');
  });

  it('未解锁的锁定文件夹不能展开，解锁后才能展开子目录', async () => {
    const taxonomy = useTaxonomyStore();
    taxonomy.locks.folders = ['私密'];
    const child = makeNode({ path: '私密/子目录', name: '子目录', children: [] });
    const wrapper = mountNode(makeNode({ path: '私密', name: '私密', children: [child] }));
    expect(wrapper.find('.arrow').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('子目录');

    setUnlockTicket('global');
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain('子目录');
    clearUnlockTicket();
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).not.toContain('子目录');
  });

  it('删除文件夹走应用内确认框：取消不删，确认后才调用 folderDelete', async () => {
    const wrapper = mountNode(makeNode());
    (await openMenu(wrapper, '.node')).find((i) => i.label === '删除（移入回收站）')!.action!();
    await nextTick();

    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('删除文件夹「素材堆」？');
    expect(mocks.folderDelete).not.toHaveBeenCalled();

    dialogButton('取消').click();
    await nextTick();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.folderDelete).not.toHaveBeenCalled();

    (await openMenu(wrapper, '.node')).find((i) => i.label === '删除（移入回收站）')!.action!();
    await nextTick();
    dialogButton('移入回收站').click();
    await vi.waitFor(() => expect(mocks.folderDelete).toHaveBeenCalledWith('素材堆'));
  });
});

describe('FolderTreePicker', () => {
  it('未解锁时不展开锁内子目录', async () => {
    const taxonomy = useTaxonomyStore();
    taxonomy.locks.folders = ['私密'];
    taxonomy.folders = {
      path: '',
      name: '',
      modification_time: 0,
      count: 0,
      children: [makeNode({ path: '私密', name: '私密', children: [makeNode({ path: '私密/子目录', name: '子目录' })] })],
    };
    const trigger = document.createElement('button');
    document.body.append(trigger);
    const wrapper = mount(FolderTreePicker, { props: { current: '', trigger }, attachTo: document.body });
    await nextTick();
    expect(document.body.textContent).toContain('私密');
    expect(document.body.textContent).not.toContain('子目录');
    expect(document.body.querySelector('.folder-picker .arrow')).toBeNull();
    wrapper.unmount();
    trigger.remove();
  });
});
