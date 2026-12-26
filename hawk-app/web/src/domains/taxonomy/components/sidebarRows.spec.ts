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
  itemBatchUpdate: vi.fn(() => Promise.resolve({ updated: 1, conflicts: [], missing_ids: [] })),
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
import Sidebar from './Sidebar.vue';
import TaxonomyRow from './TaxonomyRow.vue';
import { useQuickAccessStore } from '../quickAccess';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import { clearUnlockTicket, setUnlockTicket } from '@/shared/api/client';
import { ITEMS_MIME } from '@/shared/lib/dnd';
import { STORAGE_KEYS } from '@/shared/lib/persist';
import { itemKey, useLibraryStore } from '@/domains/library';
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

describe('Sidebar', () => {
  it('切换库浮层接收键盘焦点，按 Escape 回到唯一的库按钮', async () => {
    const sidebar = mount(Sidebar, { attachTo: document.body });
    expect(sidebar.findAll('.library-name')).toHaveLength(1);
    const trigger = sidebar.get('button.library-name');
    await trigger.trigger('click');
    await nextTick();
    expect(trigger.attributes('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(document.querySelector('.lib-panel'));

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(trigger.attributes('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger.element);
    sidebar.unmount();
  });

  it('空库仍可通过文件夹分区标题访问库根目录操作', async () => {
    const sidebar = mount(Sidebar);
    const items = await openMenu(sidebar, '.section-title');
    expect(items.some((item) => item.label === '新建文件夹')).toBe(true);
  });
});

describe('TaxonomyRow', () => {
  function mountRow(props: { kind: 'category' | 'tag'; name: string }) {
    return mount(TaxonomyRow, {
      props: { count: 5, ...props },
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
    expect(items.map((i) => i.label)).toEqual(['解锁…', '固定到快速访问', '修改锁密码…', '移除锁…']);
    expect(wrapper.find('.tax-count').exists()).toBe(false);
  });

  it('只读 viewer 只有本机固定操作', async () => {
    useLibraryStore().viewerMode = true;
    const wrapper = mountRow({ kind: 'category', name: '海报' });
    const items = await openMenu(wrapper, '.tax-row');
    expect(items.map((i) => i.label)).toEqual(['固定到快速访问']);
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

  it('方向键可折叠和展开有子项的目录，叶节点不显示展开状态', async () => {
    const child = makeNode({ path: '素材堆/子目录', name: '子目录' });
    const wrapper = mountNode(makeNode({ children: [child] }));
    const row = wrapper.get('.node');
    await row.trigger('keydown', { key: 'ArrowLeft' });
    expect(row.attributes('aria-expanded')).toBe('false');
    expect(wrapper.findAll('.node')).toHaveLength(1);
    await row.trigger('keydown', { key: 'ArrowRight' });
    expect(row.attributes('aria-expanded')).toBe('true');
    expect(wrapper.get('.node[title="素材堆/子目录"]').attributes('aria-expanded')).toBeUndefined();
  });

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
    expect(await labels()).toEqual(['解锁…', '固定到快速访问', '修改锁密码…', '移除锁…']);
    expect(wrapper.find('.count').exists()).toBe(false);
    setUnlockTicket('token');
    expect(await labels()).toContain('重新锁定');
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
    (await openMenu(wrapper, '.node')).find((i) => i.label === '移入回收站')!.action!();
    await nextTick();

    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('删除文件夹「素材堆」？');
    expect(mocks.folderDelete).not.toHaveBeenCalled();

    dialogButton('取消').click();
    await nextTick();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.folderDelete).not.toHaveBeenCalled();

    (await openMenu(wrapper, '.node')).find((i) => i.label === '移入回收站')!.action!();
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

describe('快速访问', () => {
  function openLibrary(path: string) {
    useLibraryStore().library = { name: path, path, modification_time: 0, application_version: '', scan: { periodic: false, interval: 60 } };
  }

  function mountSidebar() {
    return mount(Sidebar, { global: { stubs: { LibraryDropdown: true } } });
  }

  beforeEach(() => {
    localStorage.clear();
    mocks.itemBatchUpdate.mockClear();
    openLibrary('A');
  });

  it('各库独立恢复，过滤损坏、重复的条目', () => {
    const quick = useQuickAccessStore();
    quick.pinMenuItem('folder', '素材堆').action();
    localStorage.setItem(STORAGE_KEYS.quickAccess('B'), JSON.stringify([null, {}, { kind: 'tag', name: '海报' }, { kind: 'tag', name: '海报' }]));
    openLibrary('B');
    expect(quick.pins).toEqual([{ kind: 'tag', name: '海报' }]);
    openLibrary('A');
    expect(quick.pins).toEqual([{ kind: 'folder', name: '素材堆' }]);
  });

  it('取消固定只移除本项，移动或删除父目录会更新子路径，同时保留同名标签、分类和近似路径', () => {
    const quick = useQuickAccessStore();
    quick.pinMenuItem('folder', 'A').action();
    quick.pinMenuItem('folder', 'A/B').action();
    quick.pinMenuItem('folder', 'AB').action();
    quick.pinMenuItem('tag', 'A').action();
    quick.pinMenuItem('category', 'A').action();
    quick.pinMenuItem('folder', 'A').action();
    quick.rename('folder', 'A', 'C');
    expect(quick.pins[0]).toEqual({ kind: 'folder', name: 'C/B' });
    quick.remove('folder', 'C');
    quick.rename('category', 'A', 'D');
    expect(quick.pins).toEqual([
      { kind: 'folder', name: 'AB' },
      { kind: 'tag', name: 'A' },
      { kind: 'category', name: 'D' },
    ]);
  });

  it('固定文件夹只展示一行，父锁关闭后连同搜索结果一起隐藏子路径', async () => {
    const taxonomy = useTaxonomyStore();
    const child = makeNode({ name: '子目录', path: '素材堆/子目录' });
    taxonomy.folders = makeNode({ path: '', name: '', children: [makeNode({ children: [child] })] });
    taxonomy.locks.folders = ['素材堆', child.path];
    setUnlockTicket('global');
    const sidebar = mountSidebar();
    const quick = useQuickAccessStore();
    expect(sidebar.find('.quick-access').exists()).toBe(false);
    (await openMenu(sidebar, '.folder-tree .node')).find((item) => item.label === '固定到快速访问')!.action!();
    await nextTick();
    expect(sidebar.findAll('.quick-access .node')).toHaveLength(1);
    quick.pinMenuItem('folder', child.path).action();
    await nextTick();
    expect(sidebar.findAll('.quick-access .node')).toHaveLength(2);
    clearUnlockTicket();
    await nextTick();
    expect(sidebar.findAll('.quick-access .node')).toHaveLength(1);
    expect(sidebar.html()).not.toContain('子目录');
    // 锁定文件夹仍可接收移入，不能借此查看其子目录。
    useLibraryStore().select(itemKey('a', 'a.png'));
    await sidebar.get('.quick-access .node').trigger('drop', { dataTransfer: { getData: () => '["a"]' } });
    expect(mocks.itemBatchUpdate).toHaveBeenCalledWith(['a'], { folder_path: '素材堆', paths: ['a.png'] });
    const input = sidebar.get<HTMLInputElement>('.nav-filter input');
    await input.setValue('子目录');
    expect(sidebar.text()).toContain('无匹配项');
    taxonomy.visibilityRevision++;
    await nextTick();
    expect(input.element.value).toBe('');
    sidebar.unmount();
  });

  it.each(['tag', 'category'] as const)('可在快速访问跳转和移除 %s，拖入仅高亮当前行', async (kind) => {
    const taxonomy = useTaxonomyStore();
    taxonomy[kind === 'tag' ? 'tagList' : 'categories'] = [{ name: '海报', count: 2 }];
    const setView = vi.spyOn(useLibraryStore(), 'setView').mockImplementation(() => {});
    const sidebar = mountSidebar();
    (await openMenu(sidebar, '.tax-row')).find((item) => item.label === '固定到快速访问')!.action!();
    await nextTick();
    const row = sidebar.get('.quick-access .tax-row');
    await row.trigger('click');
    expect(setView).toHaveBeenCalledWith({ kind, name: '海报' });
    await row.trigger('dragenter', { dataTransfer: { types: [ITEMS_MIME] } });
    expect(row.classes()).toContain('drop-target');
    expect(sidebar.findAll('.drop-target')).toHaveLength(1);
    useLibraryStore().select(itemKey('a', 'a.png'));
    await row.trigger('drop', { dataTransfer: { getData: () => '["a"]' } });
    expect(row.classes()).not.toContain('drop-target');
    expect(mocks.itemBatchUpdate).toHaveBeenCalledWith(['a'], kind === 'tag' ? { add_tags: ['海报'] } : { add_categories: ['海报'] });
    expect(mocks.itemBatchUpdate).toHaveBeenCalledTimes(1);
    (await openMenu(sidebar, '.quick-access .tax-row')).find((item) => item.label === '从快速访问移除')!.action!();
    await nextTick();
    expect(sidebar.find('.quick-access').exists()).toBe(false);
    expect(sidebar.findAll('.tax-row')).toHaveLength(1);
    sidebar.unmount();
  });
});
