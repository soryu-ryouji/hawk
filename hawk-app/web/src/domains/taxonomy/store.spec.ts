// @vitest-environment jsdom
// taxonomy store 的并发计数刷新：旧响应不得覆盖后发出的新计数。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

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
  categoryList: vi.fn(() => Promise.resolve([])),
  tagList: vi.fn(() => Promise.resolve([])),
  itemList: vi.fn(),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: mocks }));

import { useTaxonomyStore } from './store';

/** 手动控制响应时机的 item/list 结果 */
function listResult(total: number) {
  return { items: [], total, offset: 0, limit: 1, total_size: 0 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  setActivePinia(createPinia());
  mocks.categoryList.mockClear();
  mocks.tagList.mockClear();
  mocks.itemList.mockClear();
});

describe('refreshTaxonomy', () => {
  it('旧请求晚到时不覆盖后发出的计数', async () => {
    const firstRoot = deferred<number>();
    const secondRoot = deferred<number>();
    let rootCalls = 0;
    mocks.itemList.mockImplementation((params: { folders_exact?: boolean }) => {
      if (params.folders_exact) {
        const root = [firstRoot, secondRoot][rootCalls++];
        return root.promise.then(listResult);
      }
      return Promise.resolve(listResult(0));
    });

    const taxonomy = useTaxonomyStore();
    const first = taxonomy.refreshTaxonomy();
    const second = taxonomy.refreshTaxonomy();

    secondRoot.resolve(7);
    await second;
    expect(taxonomy.rootCount).toBe(7);

    firstRoot.resolve(99);
    await first;
    expect(taxonomy.rootCount).toBe(7);
  });
});
