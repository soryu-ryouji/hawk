import { storage } from 'wxt/utils/storage';

export const dragEnabled = storage.defineItem('local:dragEnabled', {
  fallback: true,
});
export const quickSave = storage.defineItem('local:quickSave', {
  fallback: false,
});

/** 默认仅显示顶层，每个库独立记住用户展开的分支。 */
export function folderPickerExpanded(key: string) {
  return storage.defineItem<string[]>(`local:folderPickerExpanded:${key}`, { fallback: [] });
}
