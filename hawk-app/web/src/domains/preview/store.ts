// 预览/图片编辑域子 store：预览浮层的打开/关闭/滑动导航（原图与相邻预取所需索引）
// 与图片编辑窗口（全局单例目标 + 客户端重编码保存）。
// 引用规则：可读主 store 的 skeleton/details、同步选择并调用写操作服务；主 store 不反向依赖本 store。
import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { api } from '@/shared/api/endpoints';
import { readImageBlob } from '@/shared/lib/imageLoader';
import { ApiError, unlockGeneration } from '@/shared/api/client';
import { rotateImage, type RotateAngle } from '@/shared/lib/imageEdit';
import { loadText, saveText, STORAGE_KEYS } from '@/shared/lib/persist';
import { itemKey, restoreSelected, trashSelected, useLibraryStore } from '@/domains/library';
import { errorText } from '@/shared/lib/storeUtil';
import type { CardItem } from '@/shared/types';

export const usePreviewStore = defineStore('preview', () => {
  const library = useLibraryStore();

  /** 预览目标（条目 key：同内容多位置时定位到具体位置条目） */
  const previewId = ref<string | null>(null);

  // 预览关闭按钮显隐偏好（设置面板外观分区开关，所有端即时生效）：默认显示；
  // localStorage 记忆（web 与 Electron 均持久，同 panelWidths 的全局键）
  const hidePreviewClose = ref(loadText(STORAGE_KEYS.hidePreviewClose) === '1');

  function setHidePreviewClose(on: boolean) {
    hidePreviewClose.value = on;
    saveText(STORAGE_KEYS.hidePreviewClose, on ? '1' : '0');
  }

  // 浮层跟随 previewId 保持挂载，加载新详情期间不能复制或编辑上一项。
  const previewItem = computed(() => (previewId.value ? (library.details.get(previewId.value) ?? null) : null));
  const previewIndex = computed(() => library.indexOfKey(previewId.value ?? undefined));
  const previewNavId = (step: 1 | -1) => {
    const next = previewIndex.value >= 0 ? library.skeleton[previewIndex.value + step] : undefined;
    return next ? itemKey(next.id, next.path) : null;
  };

  function openPreview(key: string) {
    previewId.value = key;
    // 详情可能未加载（如键盘导航跳到视口外项）：按骨架索引补拉，原图先行显示
    const idx = previewIndex.value;
    if (idx >= 0) {
      // 预览项就是网格当前选择项；ItemGrid 监听选择变化并把视口外项滚入可见区域
      library.select(key);
      void library.ensureWindow(idx, idx + 1);
    }
  }

  function closePreview() {
    previewId.value = null;
  }

  function navigatePreview(step: 1 | -1) {
    const next = previewNavId(step);
    if (next) {
      openPreview(next);
    }
  }

  /** 删除/恢复当前预览项，并显示下一张；无下一张时回退上一张，都没有则关闭预览 */
  async function removePreview() {
    const key = previewId.value;
    if (!key) {
      return;
    }
    const generation = unlockGeneration;
    const fallback = previewNavId(1) ?? previewNavId(-1);
    library.select(key);
    await (library.isTrash ? restoreSelected() : trashSelected());
    // 等待写入时可能已关掉预览、翻页或重新上锁。
    if (generation !== unlockGeneration || previewId.value !== key) return;
    if (fallback && fallback !== key && library.indexOfKey(fallback) >= 0) {
      openPreview(fallback);
    } else {
      closePreview();
    }
  }

  /** 网格拿到骨架即可打开编辑器。编辑始终绑定所选文件的内容与路径。 */
  const editorTarget = ref<CardItem | null>(null);

  function openEditor(item: CardItem) {
    editorTarget.value = item;
  }

  function closeEditor() {
    editorTarget.value = null;
  }

  /** 旋转重编码后只替换当前路径的详情，预览跟随新的内容 id。 */
  async function saveImageEdit(item: CardItem, angle: RotateAngle): Promise<boolean> {
    const key = itemKey(item.id, item.path);
    const generation = unlockGeneration;
    const target = editorTarget.value;
    const active = () => generation === unlockGeneration && target === editorTarget.value;
    try {
      // no-store:item/file 带 Cache-Control immutable,<img> 加载会把无 ACAO 的响应存进磁盘缓存,
      // 默认 cache 模式的 fetch 复用该缓存条目会被 CORS 拒绝(浏览器对 <img> 请求不携 Origin,服务端不返回 ACAO)
      const res = await fetch(api.fileUrl(item.id, item.path), { cache: 'no-store' });
      const original = await readImageBlob(res, item.size);
      if (!active()) return false;
      const rotated = await rotateImage(original, angle, item.ext);
      if (!active()) return false;
      // replace 按 id+path 定位写回该位置（同内容多位置时只改当前条目对应的文件）
      const updated = await api.itemReplace(item.id, rotated, item.path);
      // 已发送的写入可能成功，旧会话的响应不能恢复敏感详情或关闭新编辑器。
      if (!active()) return false;
      const updatedKey = itemKey(updated.id, updated.path);
      if (key !== updatedKey) library.details.delete(key);
      library.details.set(updatedKey, updated);
      if (previewId.value === key) {
        previewId.value = updatedKey;
      }
      library.showToast('已保存');
      return true;
    } catch (e) {
      if (!active()) return false;
      // ApiError 走错误码翻译(如 UNSUPPORTED_FORMAT),本地 Error 直接取 message
      library.showToast(e instanceof ApiError ? errorText(e) : e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  return {
    previewId,
    previewItem,
    previewIndex,
    previewNavId,
    openPreview,
    closePreview,
    navigatePreview,
    removePreview,
    hidePreviewClose,
    setHidePreviewClose,
    editorTarget,
    openEditor,
    closeEditor,
    saveImageEdit,
  };
});
