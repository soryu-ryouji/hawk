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
