import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { currentTarget, fetchFolderList, createFolder, uploadItem } from './extension-api.ts';

// 只允许扩展访问本次测试的监听器，避免发现开发者正在使用的桌面端。
const [port, folder] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}/integration/v1`;
const send = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (!url.startsWith(base + '/')) return Promise.reject(new Error('offline'));
  return send(url, { ...init, headers: { ...init.headers, Origin: 'chrome-extension://test' } });
};

const target = await currentTarget();
assert.equal(target.base, base);
assert.equal(target.label.includes('素材 库'), true);
assert.match(target.target_id, /^[a-f0-9]{64}$/);
await createFolder(target, folder);
const tree = await fetchFolderList(target);
assert(tree.children.some(child => child.path === folder && typeof child.modification_time === 'number'));
const file = new File([await readFile(new URL('./source.png', import.meta.url))], '外部文件名.jpg', { type: 'image/png' });
const input = { file, website: 'https://example.org/images?id=1', folder_path: folder };
await uploadItem(target, input);
await uploadItem(await currentTarget(target.target_id), input);
