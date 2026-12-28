import assert from 'node:assert/strict';
import test from 'node:test';
import { uploadItem } from '../lib/api.ts';
import { downloadMedia } from '../lib/download.ts';
import { mediaSource, pixivPageId, ugoiraId } from '../lib/media.ts';

const pixiv = 'https://www.pixiv.net/';
const thumb = 'https://i.pximg.net/c/250x250_80_a2/img-master/img/2022/09/04/23/54/19/101003492_square1200.jpg';
const poster = 'https://pbs.twimg.com/ext_tw_video_thumb/12345/pu/img/cover.jpg?name=small';
const mp4 = 'https://video.twimg.com/ext_tw_video/12345/pu/vid/avc1/1280x720/hd.mp4?tag=14';

test('Pixiv 无页码的动图缩略图和播放帧按作品识别，普通插画仍按页保存', () => {
  for (const src of [thumb, thumb.replace('square', 'master'), thumb.replace('square1200', 'ugoira0_master1200'),
    'https://i.pximg.net/img-original/img/2022/09/04/23/54/19/101003492_ugoira0.png']) {
    assert.equal(ugoiraId(src), '101003492');
    assert.equal(mediaSource(src, pixiv).kind, 'ugoira');
    assert.equal(mediaSource(src, pixiv).pageUrl, pixiv + 'artworks/101003492');
  }
  assert.equal(pixivPageId(pixiv + 'en/artworks/101003492?lang=en'), '101003492');
  assert.equal(pixivPageId('https://example.org/artworks/101003492'), undefined);
  assert.equal(mediaSource(thumb.replace('square', 'p0_square'), pixiv).kind, 'image');
  assert.equal(ugoiraId(thumb.replace('pximg.net', 'pximg.net.example.com')), undefined);
});

test('只请求所选视频，拒绝封面、播放列表和部分响应', async (t) => {
  const source = mediaSource(mp4, 'https://x.com/home', 'https://x.com/author/status/56789/video/2?x=1', poster);
  assert.equal(source.pageUrl, 'https://x.com/author/status/56789/video/2');
  let result;
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, mp4);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    return result;
  });
  for (result of [
    new Response('preview', { headers: { 'Content-Type': 'image/jpeg' } }),
    new Response('#EXTM3U\n#EXT-X-VERSION:3'),
    new Response('partial', { status: 206 }),
  ]) await assert.rejects(downloadMedia(source), /MP4|视频/);
  await assert.rejects(downloadMedia(mediaSource('https://pximg.net.example.org/file.mp4', pixiv, undefined, '')), /MP4/);
  await assert.rejects(downloadMedia(mediaSource(poster, 'https://x.com/home')), /MP4/);
  assert.equal(request.mock.callCount(), 3);
});

test('视频保存不按响应头或实际文件大小设限', async (t) => {
  const source = mediaSource(mp4, 'https://x.com/author/status/56789', undefined, poster);
  const bytes = Buffer.from('0000ftypisom0123456789');
  const size = 5 * 1024 ** 3;
  let result;
  t.mock.method(globalThis, 'fetch', async () => result);
  for (const headers of [{}, { 'Content-Length': String(size) }]) {
    result = new Response(bytes, { headers });
    const file = await downloadMedia(source);
    assert.equal(file.type, 'video/mp4');
    assert.deepEqual(Buffer.from(await file.bytes()), bytes);
  }
  // 只读取 MP4 头部，避免为回归测试实际分配数 GiB。
  const file = Object.defineProperty(new Blob([bytes], { type: 'video/mp4' }), 'size', { value: size });
  result = { status: 200, headers: new Headers(), blob: async () => file };
  assert.equal(await downloadMedia(source), file);
});

test('桌面端返回 413 时保留具体字段的错误', async (t) => {
  const target = { base: 'http://localhost', target_id: 'library', token: 'mock' };
  const error = { message: '表单文本字段超过 1 MiB' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'error', error }, { status: 413 }));
  await assert.rejects(uploadItem(target, { file: new Blob(['x']) }), error);
});
