import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rememberOriginal, cachedOriginal } from './remote-cache';
import { copyFile, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { ConnectionDescriptor, SaveFileRequest } from './ipc-contract';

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
  const url = new URL(target.api_base + '/api/v1/item/file');
  url.searchParams.set('id', request.id);
  url.searchParams.set('path', request.path);
  if (request.unlock) url.searchParams.set('unlock', request.unlock);
  const partial = `${destination}.${randomUUID()}.part`;
  try {
    if (!request.unlock) {
      const file = await cachedOriginal(target, request.id, request.path).catch(() => null);
      if (file) {
        await copyFile(file, partial);
        await rename(partial, destination);
        return;
      }
    }
    const response = await fetchFile(url, {
      headers: { Authorization: `Bearer ${target.credential}` },
      redirect: 'error',
      cache: 'no-store',
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`原文件下载失败（HTTP ${response.status}）`);
    }
    const reader = response.body.getReader();
    async function* chunks(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) return;
          yield next.value;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    await pipeline(chunks(), createWriteStream(partial, { flags: 'wx' }));
    await rename(partial, destination);
    if (!request.unlock) await rememberOriginal(target, request.id, request.path, destination).catch(() => {});
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}

// 每个位置使用独立子目录，保留同名素材和重命名后的文件名，不向系统暴露缓存路径。
export async function stageDragFile(
  target: ConnectionDescriptor,
  item: { id: string; path: string },
  directory: string,
  unlock?: string,
  fetchFile: typeof fetch = fetch,
) {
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
  await downloadRemoteItem(target, { id: item.id, path: item.path, filename, unlock }, destination, fetchFile);
  return destination;
}
