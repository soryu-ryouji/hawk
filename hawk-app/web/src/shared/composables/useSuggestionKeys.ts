import { nextTick, ref, useId, watch, type Ref } from 'vue';

// -1 表示保留输入内容。输入法选词时把方向键、回车和 Esc 留给系统。
export function useSuggestionKeys(options: Ref<readonly unknown[]>, submit: (index: number) => void, cancel: () => void) {
  const active = ref(-1);
  const listId = useId();
  watch(options, () => (active.value = -1), { flush: 'sync' });

  function onKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(e.key)) return;
    e.stopPropagation();
    e.preventDefault();
    if (e.key === 'Escape') return cancel();
    if (e.key === 'Enter') return submit(active.value);

    const n = options.value.length + 1;
    const delta = e.key === 'ArrowUp' ? -1 : 1;
    active.value = ((active.value + 1 + delta + n) % n) - 1;
    void nextTick(() => document.getElementById(listId + '-' + active.value)?.scrollIntoView?.({ block: 'nearest' }));
  }

  return { active, listId, onKeydown };
}
