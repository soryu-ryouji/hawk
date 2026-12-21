import { storage } from 'wxt/utils/storage';

export const dragEnabled = storage.defineItem('local:dragEnabled', {
  fallback: true,
});
export const quickSave = storage.defineItem('local:quickSave', {
  fallback: false,
});

/** 各素材库在完整文件夹选择器中折叠的路径。 */
export const folderPickerCollapsed = storage.defineItem<Record<string, string[]>>('local:folderPickerCollapsed', {
  fallback: {},
});
