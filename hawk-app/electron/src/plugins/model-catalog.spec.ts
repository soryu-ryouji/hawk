import { expect, it, vi } from 'vitest';
import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseModel, catalog, modelFolder, presets } from './model-catalog';
import { download } from './download';
it('可导入独立模型清单，模型隔离且不会因为显示名改变而重建索引', () => {
  const model = parseModel(readFileSync(new URL('../../../examples/siglip2-base-512.hawk-model.json', import.meta.url), 'utf8'));
  const installed = catalog([model, model, { ...model, name: '新显示名' }, presets[0]]);
  expect(installed).toHaveLength(4);
  expect(new Set(installed.map(modelFolder)).size).toBe(4);
  for (const patch of [
    { repository: '../repo' },
    { repository: 'https://example.com' },
    { revision: 'main' },
    { size: 0 },
    { code: 'run()' },
    { vision: { bytes: 1, sha256: '' } },
  ]) {
    expect(() => parseModel(JSON.stringify({ ...model, ...patch }))).toThrow('清单无效');
  }
});
it('模型断点续传，校验通过才生效，缓存命中无需联网', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hawk-weights-'));
  try {
    const file = path.join(root, 'test.onnx');
    const hash = createHash('sha256').update('model').digest('hex');
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('del', { status: 206, headers: { 'Content-Range': 'bytes 2-4/5' } }));
    const load = () => download(request, 'https://example.com', file, 5, hash, new AbortController().signal, () => {});
    writeFileSync(file + '.part', 'mo');
    await load();
    await load();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1]?.headers).toEqual({ Range: 'bytes=2-' });
    expect(readFileSync(file, 'utf8')).toBe('model');
    expect(existsSync(file + '.part')).toBe(false);
    writeFileSync(file, 'abcde');
    request.mockResolvedValueOnce(new Response('xxxxx'));
    await expect(load()).rejects.toThrow('校验失败');
    expect(existsSync(file + '.part')).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
