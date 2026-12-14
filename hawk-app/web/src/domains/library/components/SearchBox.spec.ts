// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, enableAutoUnmount } from '@vue/test-utils';
import SearchBox from './SearchBox.vue';
import { useLibraryStore } from '../store';
import { useTaxonomyStore, TagEditor } from '@/domains/taxonomy';

const skeleton = vi.hoisted(() => vi.fn(async () => ({ items: [], total_size: 0 })));
vi.mock('@/shared/api/endpoints', () => ({ api: { itemSkeleton: skeleton } }));

enableAutoUnmount(afterEach);
beforeEach(() => {
  setActivePinia(createPinia());
  skeleton.mockClear();
  useTaxonomyStore().tagList = [
    { name: '春日', count: 3 },
    { name: '春晚', count: 1 },
  ];
});

describe('搜索与标签建议', () => {
  it('中文输入法选词不提交，回车在当前视图检索，Esc 还原已应用的条件', async () => {
    const store = useLibraryStore();
    const box = mount(SearchBox, { attachTo: document.body });
    const input = box.get('input');
    input.element.focus();
    await input.setValue(' 春日   旅行 ');
    await input.trigger('keydown', { key: 'Enter', isComposing: true });
    expect(skeleton).not.toHaveBeenCalled();
    await input.trigger('keydown', { key: 'Enter' });
    expect(store.query.keywords).toEqual(['春日', '旅行']);
    input.element.focus();
    await input.setValue('其他');
    await input.trigger('keydown', { key: 'Escape' });
    expect(store.searchText).toBe('春日 旅行');
    expect(skeleton).toHaveBeenCalledTimes(1);
    await box.get('.clear').trigger('click');
    expect(store.query.keywords).toEqual([]);
    expect(skeleton).toHaveBeenCalledTimes(2);
  });
  it('方向键选择分类或标签后，清除上个视图的关键词，只请求一次', async () => {
    const store = useLibraryStore();
    store.query.keywords = ['旧'];
    useTaxonomyStore().categories = [{ name: '春季', count: 1 }];
    const box = mount(SearchBox, { attachTo: document.body });
    const input = box.get('input');
    input.element.focus();
    await input.setValue('春');
    expect(box.findAll('[role=option]')).toHaveLength(4);
    await input.trigger('keydown', { key: 'ArrowUp' });
    await input.trigger('keydown', { key: 'Enter' });
    expect(store.view).toEqual({ kind: 'tag', name: '春晚' });
    expect(store.query.keywords).toEqual([]);
    expect(skeleton).toHaveBeenCalledTimes(1);
  });
  it('标签排除已选项，Esc 放弃草稿，回车确认候选只添加一次', async () => {
    const tags = mount(TagEditor, { attachTo: document.body, props: { modelValue: ['春晚'] } });
    await tags.get('.add').trigger('click');
    await tags.get('input').setValue('草稿');
    await tags.get('input').trigger('keydown', { key: 'Escape' });
    expect(tags.emitted('add')).toBeUndefined();
    await tags.get('.add').trigger('click');
    const field = tags.get('input');
    await field.setValue('春');
    expect(tags.findAll('[role=option]')).toHaveLength(1);
    await field.trigger('keydown', { key: 'ArrowDown' });
    await field.trigger('keydown', { key: 'Enter' });
    expect(tags.emitted('add')).toEqual([['春日']]);
  });
});
