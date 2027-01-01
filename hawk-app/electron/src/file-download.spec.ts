import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadRemoteItem, stageDragFile } from './file-download';
import type { ConnectionDescriptor, SaveFileRequest } from './ipc-contract';

const target: ConnectionDescriptor = {
  api_base: 'http://192.168.1.8:27375',
  credential: 'secret',
  label: '远程库',
  remote: true,
  kind: 'lan',
};
const request: SaveFileRequest = { id: 'hash', path: '视频/片段.mp4', size: 7, filename: '片段.mp4', unlock: 'ticket' };
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(process.cwd(), '.remote-download-test-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('远程原文件下载', () => {
  it('带 id/path/unlock 鉴权请求并逐块落盘，不读取 Blob', async () => {
    const bytes = [new Uint8Array([0, 1, 2]), new Uint8Array([3, 255]), new Uint8Array([4, 5])];
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of bytes) controller.enqueue(chunk);
          controller.close();
        },
      }),
    );
    const blob = vi.spyOn(response, 'blob');
    const fetchFile = vi.fn<typeof fetch>().mockResolvedValue(response);
    const destination = path.join(directory, '片段.mp4');

    await downloadRemoteItem(target, request, destination, fetchFile);

    expect([...new Uint8Array(await readFile(destination))]).toEqual([0, 1, 2, 3, 255, 4, 5]);
    expect(blob).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual(['片段.mp4']);
    const [url, init] = fetchFile.mock.calls[0];
    const parsed = new URL(String(url));
    expect(parsed.origin).toBe(target.api_base);
    expect(parsed.pathname).toBe('/api/v1/item/file');
    expect(parsed.searchParams.get('id')).toBe('hash');
    expect(parsed.searchParams.get('path')).toBe('视频/片段.mp4');
    expect(parsed.searchParams.get('unlock')).toBe('ticket');
    expect(parsed.search).not.toContain('secret');
    expect(init).toMatchObject({ headers: { Authorization: 'Bearer secret' }, redirect: 'error', cache: 'no-store' });
  });

  it.each<{ status: number; headers: Record<string, string>; content: string }>([
    { status: 206, headers: {}, content: 'abcd' },
    { status: 200, headers: { 'Content-Range': 'bytes 0-3/8' }, content: 'abcd' },
    { status: 200, headers: {}, content: 'ab' },
    { status: 200, headers: {}, content: 'abcde' },
    { status: 200, headers: { 'Content-Length': '2' }, content: 'abcd' },
  ])('原文件响应不完整时保留已有目标并删除临时文件：%j', async ({ status, headers, content }) => {
    const destination = path.join(directory, '旧文件.mp4');
    await writeFile(destination, 'previous');
    const fetchFile = vi.fn(async () => new Response(content, { status, headers }));
    const original = { ...request, size: 4 };
    await expect(downloadRemoteItem(target, original, destination, fetchFile)).rejects.toThrow();
    expect(await readFile(destination, 'utf8')).toBe('previous');
    expect(await readdir(directory)).toEqual(['旧文件.mp4']);
  });

  it('下载过程中断时保留原件且不遗留临时文件', async () => {
    const destination = path.join(directory, '已有.mp4');
    await writeFile(destination, 'original');
    let count = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (count++ === 0) controller.enqueue(new Uint8Array([1, 2]));
        else controller.error(new Error('中断'));
      },
    });
    await expect(downloadRemoteItem(target, request, destination, async () => new Response(stream))).rejects.toThrow('中断');
    expect(await readFile(destination, 'utf8')).toBe('original');
    expect(await readdir(directory)).toEqual(['已有.mp4']);
  });

  it('压缩传输按解压后的字节数核对，允许替换已有文件', async () => {
    const destination = path.join(directory, '已有.mp4');
    await writeFile(destination, 'original');
    const response = new Response('1234567', { headers: { 'content-encoding': 'gzip', 'content-length': '5' } });
    await downloadRemoteItem(target, request, destination, async () => response);
    expect(await readFile(destination, 'utf8')).toBe('1234567');
    expect(await readdir(directory)).toEqual(['已有.mp4']);
  });

  it('拖出时必须核对所选条目的大小，不能把短响应当作原件', async () => {
    const item = { id: 'a'.repeat(64), path: '远程/原图.png', size: 4 };
    const stage = path.join(directory, 'drag');
    await expect(stageDragFile(target, item, stage, undefined, async () => new Response('ab'))).rejects.toThrow();
    expect(await readdir(stage)).toEqual([]);
  });

  it('HTTP 失败不留下半成品，本机连接不会误走远程下载', async () => {
    const fetchFile = vi.fn<typeof fetch>().mockResolvedValue(new Response('missing', { status: 404 }));
    const destination = path.join(directory, 'missing.mp4');
    await expect(downloadRemoteItem(target, request, destination, fetchFile)).rejects.toThrow('HTTP 404');
    expect(await readdir(directory)).toEqual([]);
    await expect(downloadRemoteItem({ ...target, remote: false, kind: 'local' }, request, destination, fetchFile)).rejects.toThrow('仅远程');
    expect(fetchFile).toHaveBeenCalledOnce();
  });
});

it('只有缩略图时从远端准备原件，使用当前文件名', async () => {
  const fetchFile = vi.fn(async () => new Response('original'));
  const file = await stageDragFile(target, { id: 'a'.repeat(64), path: '目录/新名字.png', size: 8 }, path.join(directory, '0'), undefined, fetchFile);
  expect(path.basename(file)).toBe('新名字.png');
  expect(await readFile(file, 'utf8')).toBe('original');
  expect(fetchFile).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/api/v1/item/file' }), expect.anything());
});
it('拒绝把非媒体文件放入系统拖出目录', async () => {
  await expect(stageDragFile(target, { id: 'a'.repeat(64), path: 'a.png.exe', size: 8 }, path.join(directory, '0'))).rejects.toThrow('文件名');
});
