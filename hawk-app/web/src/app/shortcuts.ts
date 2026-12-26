// 全局快捷键：焦点在输入框时跳过。
// 空格 展开/关闭预览（视频相同）；方向键 网格中移动选中框；
// 数字 1–5 评分、0 清除、Delete 回收/恢复、Esc 关浮层、Cmd/Ctrl+A 全选、Cmd/Ctrl+C 复制图片。
import { useEventListener } from '@vueuse/core';
import { useLibraryStore, restoreSelected, setStarForSelected, trashSelected } from '@/domains/library';
import { usePreviewStore } from '@/domains/preview';
import { useTaxonomyStore } from '@/domains/taxonomy';
import { hasUnlockTicket } from '@/shared/api/client';
import { useContextMenu } from '@/shared/composables/useContextMenu';
import type { Ref } from 'vue';
import type { ItemGrid } from '@/domains/library';
import { copyImageToClipboard } from '@/shared/lib/clipboard';

export function useShortcuts(grid: Readonly<Ref<InstanceType<typeof ItemGrid> | null>>) {
  const store = useLibraryStore();
  const taxonomy = useTaxonomyStore();
  const preview = usePreviewStore();
  const menu = useContextMenu();

  useEventListener(window, 'keydown', (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || preview.editorTarget) return;
    if (hasUnlockTicket() && (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      if (!e.repeat) taxonomy.relockAll();
      return;
    }
    if (menu.state.visible) {
      if (e.key === 'Escape') menu.close();
      return;
    }
    // 即使焦点还在底层页面，也不让 Delete、全选等穿透对话框。
    if (document.querySelector('[aria-modal="true"], body > .mask, .drawer-scrim, .mobile-search-mask')) return;
    if (!preview.previewId && (e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      if (e.repeat) return;
      if (e.altKey) {
        document.querySelector<HTMLElement>('.filter-panel.open')?.hidePopover();
        store.resetFilters();
      } else store.toggleFilterBar();
      return;
    }
    if (document.querySelector('.filter-panel.open')) return;
    if (!preview.previewId && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      if (e.key.toLowerCase() === 'f' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const field = [...document.querySelectorAll<HTMLInputElement>('.search-box input')].find((el) => el.getClientRects().length);
        if (field) {
          field.focus();
          field.select();
        } else document.querySelector<HTMLButtonElement>('.mobile-search-btn')?.click();
        return;
      }
      if (e.key === ',') {
        e.preventDefault();
        document.querySelector<HTMLButtonElement>('.settings-btn')?.click();
        return;
      }
    }
    if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest('input, textarea, select'))) return;
    if (grid.value?.selecting) {
      if (e.key === 'Escape') grid.value.cancelMarquee();
      return;
    }
    if (e.key === 'Escape') {
      if (preview.previewId) preview.closePreview();
      else store.clearSelection();
      return;
    }

    if (
      e.key.toLowerCase() === 'm' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      !preview.previewId &&
      !e.repeat &&
      store.selection.length &&
      !store.editLocked &&
      !store.isTrash
    ) {
      e.preventDefault();
      grid.value?.openMoveDialog();
      return;
    }

    if (/^[0-5]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      if (e.repeat || store.editLocked || store.lockedView || store.isTrash) return;
      if (e.target instanceof Element && e.target.closest('button, [role="button"], [role="menu"], [contenteditable="true"]')) return;
      // 预览期间即使后台选区变化，也只给当前这一张评分。
      if (preview.previewId) {
        if (preview.previewIndex < 0) return;
        store.select(preview.previewId);
      }
      if (!store.selection.length) return;
      e.preventDefault();
      void setStarForSelected(Number(e.key));
      return;
    }

    if (e.key === ' ') {
      if (e.target instanceof Element && e.target.closest('button:focus-visible, [role="button"]:focus-visible')) return;
      e.preventDefault();
      if (e.repeat) return;
      if (preview.previewId) {
        preview.closePreview();
      } else if (store.activeKey) {
        preview.openPreview(store.activeKey);
      }
      return;
    }

    if (e.key === 'Delete' || e.key === 'Backspace') {
      // 只读查看（局域网 viewer）与远端受限写：编辑类快捷键禁用
      if (store.editLocked || e.repeat) {
        return;
      }
      if (preview.previewId) {
        e.preventDefault();
        void preview.removePreview();
      } else if (store.selection.length > 0) {
        void (store.isTrash ? restoreSelected() : trashSelected());
      }
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && !e.shiftKey && !e.altKey) {
      // 复制图片：预览中复制当前图；网格中恰好单选时复制选中图。
      // 多选/无选不拦截——保留浏览器默认的文本复制行为
      const target = preview.previewId ? preview.previewItem : store.selection.length === 1 ? store.primarySelected : null;
      if (target?.resource_kind === 'image') {
        e.preventDefault();
        void copyImageToClipboard(target)
          .then(() => store.showToast('已复制图片'))
          .catch((err: unknown) => store.showToast(`复制图片失败：${err instanceof Error ? err.message : String(err)}`));
      }
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      if (!preview.previewId && !e.repeat) {
        // 按住不放时 keydown 自动重复：全选幂等，重复触发只是白重建选择集
        store.selectAll();
      }
      return;
    }

    if (preview.previewId) {
      // 预览中：←→ 切换图片，其余方向键不落到网格
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        preview.navigatePreview(e.key === 'ArrowRight' ? 1 : -1);
      }
      return;
    }

    if (e.key.startsWith('Arrow') && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
      const dy = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
      grid.value?.navigate(dx, dy, e.shiftKey);
    }
  });
}
