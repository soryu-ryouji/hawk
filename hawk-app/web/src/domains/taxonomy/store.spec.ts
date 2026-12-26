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
  libraryCounts: vi.fn(),
}));
vi.mock('@/shared/api/endpoints', () => ({ api: mocks }));

import { useTaxonomyStore } from './store';

function counts(root: number) {
  return { root, all: root + 1, untagged: 1, uncategorized: 2, trash: 3 };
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
  mocks.libraryCounts.mockClear();
});

describe('refreshTaxonomy', () => {
  it('持续导入时侧栏无需等到最后一批才能刷新', async () => {
    vi.useFakeTimers();
    try {
      const taxonomy = useTaxonomyStore();
      mocks.libraryCounts.mockResolvedValueOnce(counts(9));
      for (let i = 0; i < 5; i++) {
        taxonomy.refreshTaxonomySoon();
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(mocks.libraryCounts).toHaveBeenCalledTimes(1);
      expect(taxonomy.allCount).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('旧请求晚到时不覆盖后发出的计数', async () => {
    const firstRoot = deferred<number>();
    const secondRoot = deferred<number>();
    mocks.libraryCounts.mockReturnValueOnce(firstRoot.promise.then(counts)).mockReturnValueOnce(secondRoot.promise.then(counts));

    const taxonomy = useTaxonomyStore();
    const first = taxonomy.refreshTaxonomy();
    const second = taxonomy.refreshTaxonomy();

    secondRoot.resolve(7);
    await second;
    expect(taxonomy.rootCount).toBe(7);

    firstRoot.resolve(99);
    await first;
    expect(taxonomy.rootCount).toBe(7);
    expect(taxonomy.allCount).toBe(8);
    expect(taxonomy.trashTotal).toBe(3);
    expect(taxonomy.uncategorizedCount).toBe(2);
    expect(taxonomy.untaggedCount).toBe(1);
    expect(mocks.libraryCounts).toHaveBeenCalledTimes(2);
  });
});
