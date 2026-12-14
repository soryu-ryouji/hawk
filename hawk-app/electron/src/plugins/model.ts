import { net } from 'electron';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { CONFIG_DIR } from '../paths';

const revision = 'dedd1e35000301332db9d8d769b3c0f9d5af72ad';
const base = 'https://huggingface.co/onnx-community/siglip2-base-patch16-224-ONNX/resolve/' + revision + '/';
export const modelDir = path.join(CONFIG_DIR, 'ai', 'siglip2-' + revision.slice(0, 8));
const files = [
  ['tokenizer_config.json', 47240, '7c3a247599e741bceba1a3fe0285aea88d1044dc1fad2caa1e48cdd9fd25f630'],
  ['tokenizer.json', 34363039, 'cb9140fae3ac5122c972d37adf83e1248471a38147ad76f8215c8872c6fd8322'],
  ['onnx/vision_model_quantized.onnx', 94553333, '5f2b401c1a4fc095702a5d45348e17ad46c4f87064085365b43c6e8eaa5c0070'],
  ['onnx/text_model_quantized.onnx', 283438275, '3a0603d3a00c05a80a6ded4743c16aaac7b1e62cdcc7e362e7ce418659b96400'],
] as const;
async function verified(file: string, hash: string, signal: AbortSignal) {
  const digest = createHash('sha256');
  try {
    for await (const chunk of createReadStream(file, { signal })) digest.update(chunk);
    return digest.digest('hex') === hash;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

export async function prepareModel(signal: AbortSignal, progress: (fraction: number) => void) {
  await mkdir(modelDir, { recursive: true });
  let finished = 0;
  const total = files.reduce((n, [, size]) => n + size, 0);
  for (const [name, size, hash] of files) {
    signal.throwIfAborted();
    const file = path.join(modelDir, path.basename(name));
    if (!(await verified(file, hash, signal))) {
      const partial = file + '.' + crypto.randomUUID() + '.part';
      try {
        const stop = AbortSignal.any([signal, AbortSignal.timeout(30 * 60 * 1000)]);
        const response = await net.fetch(base + name, { signal: stop, credentials: 'omit', cache: 'no-store' });
        if (!response.ok || !response.body) throw new Error('模型下载失败 HTTP ' + response.status);
        let bytes = 0;
        const digest = createHash('sha256');
        const reader = response.body.getReader();
        async function* chunks() {
          for (;;) {
            const result = await reader.read();
            if (result.done) return;
            bytes += result.value.byteLength;
            if (bytes > size) throw new Error('模型大小不匹配');
            digest.update(result.value);
            progress((finished + bytes) / total);
            yield result.value;
          }
        }
        await pipeline(chunks(), createWriteStream(partial, { flags: 'wx' }), { signal: stop });
        if (bytes !== size || digest.digest('hex') !== hash) throw new Error('模型文件校验失败，请重新启用');
        await rename(partial, file);
      } finally {
        await rm(partial, { force: true });
      }
    }
    finished += size;
  }
}
