// @vitest-environment jsdom
import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLibraryStore } from '@/domains/library';
import { useImporterStore } from './store';

const requests = vi.hoisted(() => ({ itemUpload: vi.fn(), folderCreate: vi.fn() }));
vi.mock('@/shared/api/endpoints', () => ({ api: requests }));

const files = [new File(['a'], 'a.png'), new File(['b'], 'b.png')];
const duplicate = { skipped: true, already_existed: true };

beforeEach(() => {
  vi.resetAllMocks();
  setActivePinia(createPinia());
  useLibraryStore().role = 'editor';
});

afterEach(() => {
  vi.restoreAllMocks();
  useLibraryStore().clearSession();
});

function switchLibrary() {
  const library = useLibraryStore();
  library.clearSession();
  library.role = 'editor';
}

it('切库撤下重复询问，旧批次结束时不清除新库的进度与询问', async () => {
  const importer = useImporterStore();
  requests.itemUpload.mockResolvedValue(duplicate);
  const old = importer.importEntries([], undefined, files);
  await flushPromises();
  expect(importer.dupPrompt).not.toBeNull();
  switchLibrary();
  expect(importer.importProgress).toBeNull();
  expect(importer.dupPrompt).toBeNull();

  const next = importer.importEntries([], undefined, [files[1]]);
  await old;
  await flushPromises();
  expect(importer.importProgress).toEqual({ total: 1, done: 0 });
  expect(importer.dupPrompt).not.toBeNull();
  expect(useLibraryStore().toast).toBeNull();
  importer.resolveDuplicatePolicy('skip');
  await next;
  expect(requests.itemUpload).toHaveBeenCalledTimes(2);
  expect(importer.importProgress).toBeNull();
});

it('选择导入副本后立即切库，不重试原文件也不发送下一项', async () => {
  const importer = useImporterStore();
  requests.itemUpload.mockResolvedValueOnce(duplicate);
  const pending = importer.importEntries([], undefined, files);
  await flushPromises();
  importer.resolveDuplicatePolicy('import');
  switchLibrary();
  await pending;
  expect(requests.itemUpload).toHaveBeenCalledTimes(1);
  expect(useLibraryStore().toast).toBeNull();
});

it('切库前已发出的上传返回重复结果时，不再询问', async () => {
  const importer = useImporterStore();
  requests.itemUpload.mockResolvedValueOnce(duplicate);
  const pending = importer.importEntries([], undefined, files);
  switchLibrary();
  await pending;
  expect(requests.itemUpload).toHaveBeenCalledTimes(1);
  expect(importer.dupPrompt).toBeNull();
  expect(useLibraryStore().toast).toBeNull();
});

it('建目录过程中切库，不在新库续建其他目录或导入文件', async () => {
  const folder = (name: string) =>
    ({ name, isDirectory: true, createReader: () => ({ readEntries: (done: (entries: FileSystemEntry[]) => void) => done([]) }) }) as FileSystemDirectoryEntry;
  const file = { name: 'a.png', isFile: true, file: (done: (file: File) => void) => done(files[0]) } as FileSystemFileEntry;
  requests.folderCreate.mockImplementationOnce(switchLibrary);
  await useImporterStore().importEntries([folder('A'), folder('B'), file], 'target');
  expect(requests.folderCreate).toHaveBeenCalledExactlyOnceWith('A', 'target');
  expect(requests.itemUpload).not.toHaveBeenCalled();
  expect(useLibraryStore().toast).toBeNull();
});

it('旧库收集文件失败，不清除新批次的进度或显示旧错误', async () => {
  const importer = useImporterStore();
  const unreadable = {
    name: 'old.png',
    isFile: true,
    file: (_done: FileCallback, fail: ErrorCallback) => fail(new DOMException('读取失败')),
  } as FileSystemFileEntry;
  const old = importer.importEntries([unreadable]);
  switchLibrary();
  requests.itemUpload.mockResolvedValueOnce(duplicate);
  const next = importer.importEntries([], undefined, [files[0]]);
  await old;
  expect(importer.importProgress).toEqual({ total: 1, done: 0 });
  expect(useLibraryStore().toast).toBeNull();
  importer.resolveDuplicatePolicy('skip');
  await next;
});

it('切库后忽略上个文件选择器返回的文件', () => {
  const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
  const importer = useImporterStore();
  importer.pickFiles();
  const input = click.mock.contexts[0] as HTMLInputElement;
  switchLibrary();
  Object.defineProperty(input, 'files', { value: files });
  input.dispatchEvent(new Event('change'));
  expect(requests.itemUpload).not.toHaveBeenCalled();
  expect(importer.importProgress).toBeNull();
});
