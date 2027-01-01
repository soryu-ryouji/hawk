import path from 'node:path';
import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { rememberOriginal, cachedOriginal } from './remote-cache';
import type { ConnectionDescriptor, RemoteFile, SaveFileRequest } from './ipc-contract';

/** 将当前远程库的原文件分块写入目标位置；不经过 renderer，也不生成 Blob。 */
export async function downloadRemoteItem(
  target: ConnectionDescriptor,
  request: SaveFileRequest,
  destination: string,
  fetchFile: typeof fetch = fetch,
): Promise<void> {
  if (!target.remote) {
    throw new Error('仅远程素材需要下载');
  }
  if (!Number.isSafeInteger(request.size) || request.size < 0) throw new Error('原文件大小无效');
  const url = new URL(target.api_base + '/api/v1/item/file');
  url.searchParams.set('id', request.id);
  url.searchParams.set('path', request.path);
  if (request.unlock) url.searchParams.set('unlock', request.unlock);
  const partial = path.join(path.dirname(destination), `.hawk-${randomUUID()}.part`);
  try {
    if (!request.unlock) {
      const file = await cachedOriginal(target, request.id, request.path).catch(() => null);
      if (file) {
        await copyFile(file, partial);
        if ((await stat(partial)).size !== request.size) throw new Error('缓存大小与所选原件不符');
        await rename(partial, destination);
        return;
      }
    }
    const response = await fetchFile(url, {
      headers: { Authorization: `Bearer ${target.credential}` },
      redirect: 'error',
      cache: 'no-store',
    });
    if (response.status !== 200 || response.headers.has('content-range') || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`原文件下载失败（HTTP ${response.status}）`);
    }
    // fetch 会解压，只有未编码响应的 Content-Length 才能直接与条目大小比较。
    const encoding = response.headers.get('content-encoding')?.toLowerCase();
    const length = response.headers.get('content-length');
    if ((!encoding || encoding === 'identity') && length !== null && Number(length) !== request.size) {
      await response.body.cancel().catch(() => {});
      throw new Error('原文件大小已变化，请刷新后重试');
    }
    const body = response.body;
    async function* chunks(): AsyncGenerator<Uint8Array> {
      let received = 0;
      for await (const chunk of body) {
        received += chunk.byteLength;
        if (received > request.size) throw new Error('原文件超过预期大小');
        yield chunk;
      }
      if (received !== request.size) throw new Error('原文件下载不完整');
    }
    // writeFile 按异步迭代器逐块写入，打开和关闭完成后才会返回或抛错。
    try {
      await writeFile(partial, chunks(), { flag: 'wx' });
    } finally {
      await body.cancel().catch(() => {});
    }
    await rename(partial, destination);
    if (!request.unlock) await rememberOriginal(target, request.id, request.path, destination).catch(() => {});
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}

// 每个位置使用独立子目录，保留同名素材和重命名后的文件名，不向系统暴露缓存路径。
export async function stageDragFile(target: ConnectionDescriptor, item: RemoteFile, directory: string, unlock?: string, fetchFile: typeof fetch = fetch) {
  const filename = path.win32.basename(item.path);
  if (
    !/^[a-f0-9]{64}$/.test(item.id) ||
    /[<>:"|?*]/.test(filename) ||
    [...filename].some((c) => c.charCodeAt(0) < 32) ||
    /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(filename) ||
    !/[.](jpe?g|png|gif|webp|avif|bmp|tiff?|heic|heif|svg|ico|jxl|mp4|mov|m4v|webm|mkv|avi|wmv|flv|mpg|mpeg)$/i.test(filename)
  )
    throw new Error('不支持的文件名');
  await mkdir(directory);
  const destination = path.join(directory, filename);
  await downloadRemoteItem(target, { id: item.id, path: item.path, size: item.size, filename, unlock }, destination, fetchFile);
  return destination;
}
