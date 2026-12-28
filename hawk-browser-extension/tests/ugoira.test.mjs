import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { downloadUgoira } from '../lib/ugoira.ts';

const metadata = 'https://www.pixiv.net/ajax/illust/1234/ugoira_meta';
const originalSrc = 'https://i.pximg.net/img-zip-ugoira/img/2022/09/04/23/54/19/1234_ugoira1920x1080.zip';
const frames = [{ file: '000000.jpg', delay: 125 }, { file: '000001.jpg', delay: 125 }];

test('按 Pixiv 帧列表顺序生成循环 GIF，累计时长保留到 10 ms，下载帧包不携带登录态', async (t) => {
  const calls = [];
  const zip = zipSync({ '000001.jpg': Uint8Array.of(23), '000000.jpg': Uint8Array.of(42) });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.credentials]);
    assert.equal(options.redirect, 'error');
    return url === metadata ? Response.json({ body: { originalSrc, frames } }) : new Response(zip);
  });
  // Node 没有浏览器位图解码和画布，仅替代这两个接口，ZIP、调色板和 GIF 编码都使用实际实现。
  const decoded = [];
  let open = 0;
  globalThis.createImageBitmap = async (blob) => {
    assert.equal(open++, 0);
    decoded.push((await blob.bytes())[0]);
    return { width: 2, height: 1, close: () => open-- };
  };
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      return {
        canvas: this,
        drawImage() {},
        getImageData: () => ({ data: Uint8ClampedArray.of(decoded.at(-1), 0, 0, 255, 0, 255, 0, 255) }),
      };
    }
  };
  t.after(() => {
    delete globalThis.createImageBitmap;
    delete globalThis.OffscreenCanvas;
  });
  const file = await downloadUgoira('1234', 'https://www.pixiv.net/artworks/1234');
  assert.deepEqual(calls, [[metadata, 'include'], [originalSrc, 'omit']]);
  assert.deepEqual(decoded, [42, 23]);
  assert.equal(open, 0);
  assert.equal(file.type, 'image/gif');
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(bytes.toString('ascii', 0, 6), 'GIF89a');
  assert.equal(bytes.readUInt16LE(6), 2);
  assert.equal(bytes.readUInt16LE(8), 1);
  assert(bytes.includes(Buffer.from('NETSCAPE2.0\x03\x01\x00\x00')));
  const delays = [];
  for (let i = 0; i + 7 < bytes.length; i++) {
    if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 4) delays.push(bytes.readUInt16LE(i + 4));
  }
  assert.deepEqual(delays, [13, 12]);
  assert.equal(bytes.at(-1), 0x3b);
});

test('拒绝权限不足、只有小图包、错作品、伪造地址和无效帧，不下载预览图', async (t) => {
  let body;
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ body }));
  await assert.rejects(downloadUgoira('../1234'), /编号/);
  assert.equal(request.mock.callCount(), 0);
  for (body of [
    null, { src: originalSrc, frames },
    { originalSrc: originalSrc.replace('1234_', '9999_'), frames },
    { originalSrc: originalSrc.replace('pximg.net', 'pximg.net.example.com'), frames },
    { originalSrc: originalSrc.replace('https:', 'http:'), frames },
    { originalSrc, frames: [] },
    { originalSrc, frames: [frames[0], { file: '../1.jpg', delay: 100 }] },
    { originalSrc, frames: [frames[0], { file: '000001.jpg', delay: -1 }] },
  ]) {
    request.mock.resetCalls();
    await assert.rejects(downloadUgoira('1234', 'https://pixiv.net.example.com/'), /Pixiv/);
    assert.equal(request.mock.callCount(), 1);
    assert.equal(request.mock.calls[0].arguments[1].credentials, 'omit');
  }
});

test('帧包超限、缺帧或被拒绝时中止转换', async (t) => {
  let archive;
  t.mock.method(globalThis, 'fetch', async (url) => url === metadata ? Response.json({ body: { originalSrc, frames } }) : archive);
  archive = new Response(null, { headers: { 'Content-Length': String(65 * 1024 ** 2) } });
  await assert.rejects(downloadUgoira('1234'), /64 MiB/);
  archive = new Response(zipSync({ '000000.jpg': Uint8Array.of(1) }));
  await assert.rejects(downloadUgoira('1234'), /不完整/);
  archive = new Response(null, { status: 403 });
  await assert.rejects(downloadUgoira('1234'), /403/);
});
