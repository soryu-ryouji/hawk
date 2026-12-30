// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { itemsDragOver, readItemsDrop, startNativeItemsDrag } from './dnd';
import { shell } from './platform';

const image = new File([], 'a.png');
const video = new File([], 'b.mp4');
vi.mock('./platform', () => ({ shell: { dragFiles: vi.fn(), isOutgoingFile: (file: File) => file === image || file === video } }));
function drag(files: File[]) {
  return Object.assign(new Event('drop', { cancelable: true }), { dataTransfer: { types: ['Files'], files, getData: () => '' } }) as unknown as DragEvent;
}
afterEach(() => {
  window.dispatchEvent(new Event('pointerdown'));
});

it('原生多选拖回侧栏按库内素材处理，不再冒泡导入', () => {
  const keys = ['1\na.png', '2\nb.mp4'];
  startNativeItemsDrag(keys, ['a.png', 'b.mp4'], 'token', 'data:image/png;base64,preview');
  expect(shell.dragFiles).toHaveBeenCalledWith(['a.png', 'b.mp4'], 'token', 'data:image/png;base64,preview');
  const over = drag([]);
  expect(itemsDragOver(over)).toBe(true);
  expect(over.dataTransfer?.dropEffect).toBe('copy');
  const drop = drag([video, image]);
  expect(readItemsDrop(drop)).toEqual(keys);
  expect(drop.defaultPrevented).toBe(true);
});
it('同名外部文件仍走导入', () => {
  startNativeItemsDrag(['1\na.png'], ['a.png']);
  const drop = drag([new File([], 'a.png')]);
  expect(readItemsDrop(drop)).toBeNull();
  expect(drop.defaultPrevented).toBe(false);
});
it('窗口外结束后清除拖拽状态', () => {
  startNativeItemsDrag(['1\na.png'], ['a.png']);
  window.dispatchEvent(new MouseEvent('mousemove', { buttons: 0 }));
  expect(itemsDragOver(drag([]))).toBe(false);
  expect(readItemsDrop(drag([image]))).toBeNull();
});
