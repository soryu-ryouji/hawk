<script setup lang="ts">
// 共享远程图片：经有界优先级加载器取图（fetch + AbortController + ObjectURL）。
// 根节点默认是 <img>，加载期间无 src（保留布局占位），loader 就绪后写入 ObjectURL；
// 组件卸载 / URL 变化时释放订阅并取消在途请求，失败按加载器策略退避重试。
// 可选 #error 插槽：加载或解码失败时渲染自定义错误占位（slot prop retry/error），
// 不传时保持 <img> 根节点（预览浮层自行展示失败状态）；state 事件携带发出时的 stateKey，
// 避免旧组件滞后事件被调用方误归到新的当前项。
import { computed, ref, watch } from 'vue';
import { useImageSource } from '@/shared/composables/useImageSource';
import type { ImageLoadOptions } from '@/shared/lib/imageLoader';

defineOptions({ inheritAttrs: false });

const props = withDefaults(
  defineProps<{
    src: string | null | undefined;
    alt?: string;
    imageOptions?: ImageLoadOptions;
    /** state 事件携带的发出时标识（默认 null） */
    stateKey?: string | number | null;
  }>(),
  { alt: '', stateKey: null },
);
const emit = defineEmits<{ state: [state: 'loading' | 'ready' | 'error', key: string | number | null] }>();

const { src: loaded, loading, failed, error, retry } = useImageSource(() => props.src, props.imageOptions);
// ObjectURL 取回成功但浏览器解码失败（损坏文件等）也归为错误态，交给错误槽/调用方处理。
const decodeFailed = ref(false);
const showError = computed(() => failed.value || decodeFailed.value);

function emitState(state: 'loading' | 'ready' | 'error') {
  emit('state', state, props.stateKey);
}

watch(
  () => props.src,
  () => {
    decodeFailed.value = false;
    emitState('loading');
  },
  { immediate: true },
);
watch(failed, (isFailed) => {
  if (isFailed) emitState('error');
});
watch(loaded, () => {
  decodeFailed.value = false;
});

// 只接受当前 loaded URL 的事件：URL 切换后旧图滞后派发的 load/error 不得覆盖新页状态。
function isCurrentTarget(event: Event): boolean {
  const loadedUrl = loaded.value;
  return !!loadedUrl && (event.target as HTMLImageElement | null)?.getAttribute('src') === loadedUrl;
}

function onLoad(event: Event) {
  if (!isCurrentTarget(event)) return;
  emitState('ready');
}

function onError(event: Event) {
  if (!isCurrentTarget(event)) return;
  decodeFailed.value = true;
  emitState('error');
}

// 错误槽里的重试：清掉解码失败标记并重新走加载器（原图 URL 不变，由浏览器 HTTP 缓存复用）。
function retryImage() {
  decodeFailed.value = false;
  emitState('loading');
  retry();
}
</script>

<template>
  <slot v-if="showError && $slots.error" name="error" :retry="retryImage" :error="error" />
  <slot v-else-if="!loaded && $slots.placeholder" name="placeholder" :loading="loading" />
  <img v-else v-bind="$attrs" :src="loaded ?? undefined" :alt="loaded ? alt : ''" @load="onLoad" @error="onError" />
</template>
