// 组件侧图片加载状态：把 URL 交给共享加载器，暴露 ObjectURL 与 loading/failed，
// 作用域销毁、URL 变化或 enabled 变为 false（离屏）时释放订阅（最后一个订阅者释放即取消在途请求）。
import { getCurrentScope, onScopeDispose, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue';
import { imageLoader, type ImageHandle, type ImageLoadOptions } from '@/shared/lib/imageLoader';

export interface UseImageSourceOptions extends ImageLoadOptions {
  /** 是否启用加载（默认 true）；变为 false 时立即释放/取消，变为 true 时按需重新加载 */
  enabled?: MaybeRefOrGetter<boolean>;
}

export interface UseImageSourceReturn {
  /** 已就绪的 ObjectURL；未加载完成、失败或未启用时为 null */
  src: Ref<string | null>;
  loading: Ref<boolean>;
  failed: Ref<boolean>;
  error: Ref<unknown>;
  /** 立即重新加载当前 URL（如缩略图补发 item.updated 后） */
  retry(): void;
}

export function useImageSource(source: MaybeRefOrGetter<string | null | undefined>, options: UseImageSourceOptions = {}): UseImageSourceReturn {
  const { enabled, ...loadOptions } = options;
  const src = ref<string | null>(null);
  const loading = ref(false);
  const failed = ref(false);
  const error = ref<unknown>(null);
  let generation = 0;
  let handle: ImageHandle | null = null;

  function stop(): void {
    generation++;
    handle?.release();
    handle = null;
  }

  function reset(): void {
    stop();
    src.value = null;
    loading.value = false;
    failed.value = false;
    error.value = null;
  }

  function start(url: string | null | undefined): void {
    stop();
    const target = url ?? '';
    failed.value = false;
    error.value = null;
    if (!target) {
      src.value = null;
      loading.value = false;
      return;
    }
    // URL 变化时先撤下旧 ObjectURL，避免上一页/上一尺寸的图覆盖新目标。
    src.value = null;
    loading.value = true;
    const token = generation;
    const acquired = imageLoader.acquire(target, loadOptions);
    handle = acquired;
    acquired.promise.then(
      (result) => {
        if (token !== generation) return;
        loading.value = false;
        if (result.status === 'loaded') {
          src.value = result.url;
        }
      },
      (e: unknown) => {
        if (token !== generation) return;
        loading.value = false;
        failed.value = true;
        error.value = e;
      },
    );
  }

  watch(
    [() => toValue(source) ?? null, () => (enabled === undefined ? true : toValue(enabled))],
    ([url, active]) => {
      if (!active) {
        reset();
        return;
      }
      start(url);
    },
    { immediate: true },
  );

  if (getCurrentScope()) {
    onScopeDispose(() => {
      stop();
      loading.value = false;
    });
  }

  return {
    src,
    loading,
    failed,
    error,
    retry: () => {
      if (enabled !== undefined && !toValue(enabled)) return;
      start(toValue(source) ?? null);
    },
  };
}
