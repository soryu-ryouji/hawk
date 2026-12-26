// @vitest-environment jsdom
// 视图切换的整表加载态：远程骨架未返回时不展示上一视图，也不误报空库。
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';

vi.mock('@/shared/api/endpoints', () => ({
  api: {
    thumbnailUrl: (id: string) => `thumb-${id}`,
    itemSkeleton: vi.fn(),
    itemList: vi.fn(async () => ({ items: [] })),
    viewPreferenceSet: async () => {},
  },
}));
vi.mock('@/shared/composables/useLayout', async () => {
  const { ref } = await import('vue');
  return { useLayout: () => ({ narrow: ref(false), touch: ref(false) }) };
});

import ItemGrid from './ItemGrid.vue';
import * as layout from '../logic/layout';
import { itemKey, useLibraryStore } from '@/domains/library';
import { usePreviewStore } from '@/domains/preview';
import { api } from '@/shared/api/endpoints';
import type { Item, SkeletonItem } from '@/shared/types';

beforeEach(() => {
  setActivePinia(createPinia());
  // 缩略图经共享加载器 fetch；此用例只验证网格行为，图片请求挂起并在卸载时取消。
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    ),
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockViewport(width: number) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
  vi.spyOn(window, 'getComputedStyle').mockReturnValue({
    paddingLeft: '0px',
    paddingRight: '0px',
    paddingTop: '0px',
    paddingBottom: '0px',
  } as CSSStyleDeclaration);
}

describe('ItemGrid 整表加载', () => {
  it('加载中显示独立状态，结束后才按当前视图显示空态', async () => {
    const store = useLibraryStore();
    store.loading = true;
    const wrapper = mount(ItemGrid);

    expect(wrapper.find('.empty').text()).toBe('加载中…');
    expect(wrapper.text()).not.toContain('暂无素材');
    expect(wrapper.findAll('.card')).toHaveLength(0);

    store.loading = false;
    await nextTick();
    expect(wrapper.get('.empty h2').text()).toBe('暂无素材');
    expect(wrapper.get('.empty button').text()).toBe('导入文件');
    wrapper.unmount();
  });

  it('只读、空筛选、回收站和扫描中的视图不提供空库导入', async () => {
    const store = useLibraryStore();
    store.role = 'viewer';
    const wrapper = mount(ItemGrid);
    expect(wrapper.get('.empty').text()).toBe('暂无素材');
    expect(wrapper.find('.empty button').exists()).toBe(false);
    store.role = 'admin';
    store.indexProgress = { pending: 1, active: 0, phase: 'scan', processed: 5, total: 10 };
    await nextTick();
    expect(wrapper.get('.empty').text()).toBe('正在查找素材…');
    store.indexProgress = null;
    store.query.keywords = ['空结果'];
    await nextTick();
    expect(wrapper.get('.empty').text()).toBe('没有符合搜索或筛选条件的素材');
    store.query.keywords = [];
    store.view = { kind: 'trash' };
    await nextTick();
    expect(wrapper.get('.empty').text()).toBe('回收站为空');
    wrapper.unmount();
  });

  it('预览切到视口外条目时同步选择并滚动网格', async () => {
    mockViewport(800);

    const store = useLibraryStore();
    const preview = usePreviewStore();
    const items: Item[] = Array.from({ length: 20 }, (_, i) => ({
      annotation: null,
      categories: [],
      ext: 'jpg',
      folders: [],
      height: 800,
      id: String(i),
      resource_kind: 'image',
      modification_time: 1,
      name: String(i),
      palette: [],
      path: `${i}.jpg`,
      paths: [`${i}.jpg`],
      size: 100,
      star: 0,
      tags: [],
      url: null,
      width: 1200,
    }));
    store.skeleton = items.map((item) => ({
      id: item.id,
      path: item.path,
      size: item.size,
      star: item.star,
      width: item.width,
      height: item.height,
      resource_kind: item.resource_kind,
    }));
    store.details = new Map(items.map((item) => [itemKey(item.id, item.path), item]));
    const wrapper = mount(ItemGrid, { attachTo: document.body });
    await nextTick();
    await nextTick();

    const key = itemKey('19', '19.jpg');
    preview.openPreview(key);
    await nextTick();

    expect(store.selection).toEqual([key]);
    expect((wrapper.find('.grid-scroll').element as HTMLElement).scrollTop).toBeGreaterThan(0);
    wrapper.unmount();
  });
});

describe('ItemGrid 布局和目录浏览位置', () => {
  // 单列方图，滚到第九行内 23px。
  const rowStep = 120 + layout.CARD_META_H + layout.GRID_GAP;
  const position = 8 * rowStep + 23;
  const folderA = { kind: 'folder', path: 'A' } as const;
  const folderB = { kind: 'folder', path: 'B' } as const;

  async function openGrid() {
    mockViewport(120);
    const items: SkeletonItem[] = Array.from({ length: 20 }, (_, i) => ({
      id: String(i),
      path: `A/${i}.jpg`,
      width: 120,
      height: 120,
      size: 1,
      star: 0,
      resource_kind: 'image',
    }));
    vi.mocked(api.itemSkeleton).mockImplementation(async ({ folders }) => {
      const rows = folders?.[0] === 'B' ? items.map((item) => ({ ...item, path: `B/${item.id}.jpg` })) : items;
      return { items: rows, total_size: rows.length };
    });
    const store = useLibraryStore();
    const wrapper = mount(ItemGrid);
    onTestFinished(() => wrapper.unmount());
    const grid = wrapper.get('.grid-scroll');
    async function scroll(y: number) {
      grid.element.scrollTop = y;
      await grid.trigger('scroll');
    }
    store.setView(folderA);
    await flushPromises();
    await scroll(position);
    return { store, grid: grid.element, scroll, items };
  }

  it('评分只更新卡片，尺寸变化才重新排版，两者都复用位置索引', async () => {
    const { store, grid, items } = await openGrid();
    await flushPromises();
    const index = store.skeletonIndexMap;
    const reflow = vi.spyOn(layout, 'layoutRows');
    const details = vi.mocked(api.itemList).mockClear();
    const rated: Item = {
      ...items[8],
      star: 5,
      paths: [items[8].path],
      name: '8',
      ext: 'jpg',
      modification_time: 1,
      folders: ['A'],
      categories: [],
      tags: [],
      palette: [],
    };
    store.events.onUpdated(rated);
    await nextTick();
    expect(grid.querySelector('.card .star')?.textContent).toBe('5');
    expect(reflow).not.toHaveBeenCalled();
    expect(details).not.toHaveBeenCalled();
    expect(store.skeletonIndexMap).toBe(index);

    store.events.onUpdated({ ...rated, width: 240 });
    await nextTick();
    expect(reflow).toHaveBeenCalledTimes(1);
    expect(reflow.mock.calls[0][0][8].width).toBe(240);
    expect(store.skeletonIndexMap).toBe(index);
  });

  it('后退按原路径和行内偏移定位，前进或直接点目录各自恢复', async () => {
    const { store, grid, scroll, items } = await openGrid();
    const oldKey = itemKey(items[8].id, items[8].path);
    store.setView(folderB);
    await flushPromises();
    expect(store.indexOfKey(oldKey)).toBe(-1);
    expect(grid.scrollTop).toBe(0);
    await scroll(327);

    // A 顶部插入同内容的另一份文件，按旧行号或只按内容 id 都会定位错误。
    const changed = [{ ...items[8], path: 'A/copy.jpg' }, ...items];
    vi.mocked(api.itemSkeleton).mockResolvedValueOnce({ items: changed, total_size: changed.length });
    const details = vi.mocked(api.itemList).mockClear();
    store.goBack();
    await flushPromises();
    expect(store.skeletonIndexMap.get(items[8].id)).toEqual([0, 9]);
    expect(store.indexOfKey(oldKey)).toBe(9);
    expect(grid.scrollTop).toBe(position + rowStep);
    // 第一批详情应直接覆盖恢复后的视口，避免先拉顶部的文件。
    expect(details.mock.calls[0][0].ids).toContain(items[8].id);
    expect(details.mock.calls[0][0].ids).not.toContain('0');
    store.goForward();
    await flushPromises();
    expect(grid.scrollTop).toBe(327);
    store.setView(folderA);
    await flushPromises();
    expect(grid.scrollTop).toBe(position);
  });

  it('跨目录搜索时滚动，清空关键词再后退仍回到原位置', async () => {
    const { store, grid, scroll } = await openGrid();
    store.searchText = 'jpg';
    store.submitSearch();
    await flushPromises();
    expect(grid.scrollTop).toBe(0);
    await scroll(327);
    store.setView(folderB);
    await flushPromises();
    store.searchText = '';
    store.submitSearch();
    await flushPromises();
    store.goBack();
    await flushPromises();
    expect(grid.scrollTop).toBe(position);
  });

  it('清除筛选时回到筛选前的浏览位置', async () => {
    const { store, grid, scroll } = await openGrid();
    store.setQuery({ star: 0 });
    await flushPromises();
    expect(grid.scrollTop).toBe(0);
    await scroll(327);
    store.resetFilters();
    await flushPromises();
    expect(grid.scrollTop).toBe(position);
  });

  it('切换排序后从顶部开始', async () => {
    const { store, grid } = await openGrid();
    store.setQuery({ orderBy: 'name' });
    await flushPromises();
    expect(grid.scrollTop).toBe(0);
  });

  it('切库后同路径的目录不沿用旧位置', async () => {
    const { store, grid } = await openGrid();
    store.setView(folderB);
    await flushPromises();
    store.clearSession();
    store.setView(folderA);
    await flushPromises();
    expect(grid.scrollTop).toBe(0);
  });
});
