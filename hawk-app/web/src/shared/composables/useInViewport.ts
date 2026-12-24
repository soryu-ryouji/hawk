// 元素是否接近视口：网格用它门控缩略图加载与离屏取消，让当前视口的卡片优先出图。
// 滚动容器必须作为 root 传入，rootMargin 才会扩展该容器的 scrollport（例如网格的 .grid-scroll）；
// root: null 时 rootMargin 只扩展浏览器视口，对内部滚动容器不起预热作用。
// 不支持 IntersectionObserver 的环境（含 jsdom 单测）按可见处理，保持原有加载行为。
import { onBeforeUnmount, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue';

export interface UseInViewportOptions {
  /** 观察根：通常传滚动容器（如 .grid-scroll）；缺省为浏览器视口 */
  root?: MaybeRefOrGetter<Element | null | undefined>;
  rootMargin?: string;
}

export function useInViewport(target: Ref<HTMLElement | null>, options: UseInViewportOptions = {}) {
  const supported = typeof IntersectionObserver !== 'undefined';
  const visible = ref(!supported);
  let observer: IntersectionObserver | null = null;

  function disconnect(): void {
    observer?.disconnect();
    observer = null;
  }

  watch(
    [target, () => toValue(options.root) ?? null],
    ([el, root]) => {
      disconnect();
      if (!supported || !el) {
        visible.value = !supported;
        return;
      }
      observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (entry) visible.value = entry.isIntersecting;
        },
        { root, rootMargin: options.rootMargin ?? '200px 0px' },
      );
      observer.observe(el);
    },
    { immediate: true, flush: 'post' },
  );

  onBeforeUnmount(disconnect);
  return visible;
}
