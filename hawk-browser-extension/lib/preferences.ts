import { storage } from 'wxt/utils/storage';

export const dragEnabled = storage.defineItem('local:dragEnabled', {
  fallback: true,
});
export const quickSave = storage.defineItem('local:quickSave', {
  fallback: false,
});
