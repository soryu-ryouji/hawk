import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
async function length(file: string) {
  try {
    return (await stat(file)).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
}
async function valid(file: string, size: number, hash: string, signal: AbortSignal) {
  if ((await length(file)) !== size) return false;
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) digest.update(chunk);
  return digest.digest('hex') === hash;
}

// 只有校验通过的文件才以正式名称落盘。中断时保留已写入部分，服务器不支持续传时从头开始。
export async function download(
  fetchFile: typeof fetch,
  url: string,
  file: string,
  size: number,
  hash: string,
  signal: AbortSignal,
  progress: (bytes: number) => void,
) {
  if (await valid(file, size, hash, signal)) return;
  const partial = file + '.part';
  const stop = AbortSignal.any([signal, AbortSignal.timeout(30 * 60 * 1000)]);
  for (let attempt = 0; attempt < 5; attempt++) {
    stop.throwIfAborted();
    let bytes = await length(partial);
    if (bytes >= size) {
      if (await valid(partial, size, hash, stop)) break;
      await rm(partial, { force: true });
      bytes = 0;
    }
    try {
      const response = await fetchFile(url, { signal: stop, credentials: 'omit', cache: 'no-store', headers: bytes ? { Range: 'bytes=' + bytes + '-' } : {} });
      if (!response.ok || !response.body) throw new Error('模型下载失败 HTTP ' + response.status);
      if (response.status === 206) {
        if (response.headers.get('content-range') !== 'bytes ' + bytes + '-' + (size - 1) + '/' + size) {
          await response.body.cancel();
          throw new Error('模型续传范围无效');
        }
      } else bytes = 0;
      const reader = response.body.getReader();
      async function* chunks() {
        try {
          for (;;) {
            const result = await reader.read();
            if (result.done) return;
            bytes += result.value.byteLength;
            if (bytes > size) throw new Error('模型大小不匹配');
            progress(bytes);
            yield result.value;
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      }
      await pipeline(chunks(), createWriteStream(partial, { flags: bytes ? 'a' : 'w' }), { signal: stop });
      if (bytes !== size) throw new Error('模型下载中断，重新开启可继续下载');
      break;
    } catch (e) {
      if (attempt === 4) throw e;
      await delay(500 * (attempt + 1), undefined, { signal: stop });
    }
  }
  if (!(await valid(partial, size, hash, stop))) {
    await rm(partial, { force: true });
    throw new Error('模型文件校验失败，请重新启用');
  }
  stop.throwIfAborted();
  await rename(partial, file);
}
