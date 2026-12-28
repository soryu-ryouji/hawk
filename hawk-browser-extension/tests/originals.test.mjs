import assert from 'node:assert/strict';
import test from 'node:test';
import { artworkFromUrl, downloadImage, pixivPages, sourcePage } from '../lib/originals.ts';

const xThumb = 'https://pbs.twimg.com/media/Abc_D-9?format=webp&name=360x360';
const pixivThumb = 'https://i.pximg.net/c/250x250_80_a2/custom-thumb/img/2025/02/13/01/02/03/98765_p1_custom1200.jpg';
const pixivPage = 'https://www.pixiv.net/artworks/98765';
const pixivOriginal = 'https://i.pximg.net/img-original/img/2025/02/13/01/02/03/98765_p1.png';
const image = () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });

test('X 只取作品图，时间线、旧式后缀和原图指向同一张', () => {
  for (const url of [xThumb, 'https://pbs.twimg.com/media/Abc_D-9.jpg:large', 'https://pbs.twimg.com/media/Abc_D-9?name=orig&format=jpg']) {
    assert.deepEqual(artworkFromUrl(url), { site: 'x', id: 'Abc_D-9', format: 'jpg' });
  }
  assert.equal(artworkFromUrl('https://pbs.twimg.com/media/Abc_D-9.png:small').format, 'png');
  const home = 'https://x.com/home';
  const photo = 'https://x.com/user/status/1234/photo/2';
  assert.equal(sourcePage(xThumb, home, photo + '?tracking=1'), photo);
  assert.equal(sourcePage(xThumb, home, 'https://other.com/user/status/1234/photo/2'), home);
});

test('普通图片、头像、视频、动图封面和仿冒站点不套用原图规则', () => {
  for (const src of [
    'data:image/png;base64,abcd', 'https://example.com/media/foo.jpg',
    'https://pbs.twimg.com/profile_images/123/abc_normal.jpg', 'https://pbs.twimg.com/ext_tw_video_thumb/123/abc.jpg',
    'https://pbs.twimg.com.evil.test/media/file?format=jpg', 'https://pbs.twimg.com@evil.test/media/file',
    pixivThumb.replace('i.pximg.net', 'i.pximg.net.example.com'), pixivThumb.replace('custom-thumb', 'user-profile'),
    pixivThumb.replace('_p1', '_ugoira0'),
  ]) assert.equal(artworkFromUrl(src), null, src);
});

test('X 的 WebP 预览只尝试原始尺寸，在 404 时尝试另一种原图格式', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url);
    assert.equal(options.credentials, 'omit');
    return calls.length === 1 ? new Response(null, { status: 404 }) : image();
  });
  const file = await downloadImage(xThumb);
  assert.equal(file.type, 'image/png');
  assert.deepEqual(calls, [
    'https://pbs.twimg.com/media/Abc_D-9?format=jpg&name=orig',
    'https://pbs.twimg.com/media/Abc_D-9?format=png&name=orig',
  ]);
});

test('Pixiv 按页获取原图，作品信息和图片分开处理登录态', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.credentials]);
    assert.equal(options.redirect, 'error');
    return url === pixivOriginal ? image() : Response.json({ error: false, body: [
      { urls: { original: pixivOriginal.replace('p1.png', 'p0.jpg') } },
      { urls: { original: pixivOriginal } },
    ] });
  });
  assert.equal(sourcePage(pixivThumb, 'https://www.pixiv.net/'), pixivPage);
  await downloadImage(pixivThumb, pixivPage);
  await downloadImage(pixivThumb, 'https://example.com/');
  await downloadImage(pixivOriginal, pixivPage);
  const pages = 'https://www.pixiv.net/ajax/illust/98765/pages';
  assert.deepEqual(calls, [[pages, 'include'], [pixivOriginal, 'omit'], [pages, 'omit'], [pixivOriginal, 'omit'], [pixivOriginal, 'omit']]);
});

test('Pixiv 缺页、错页、其他作品、非原图或不可信地址均拒绝下载', async (t) => {
  let candidate;
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: false, body: [{}, { urls: { original: candidate } }] }));
  for (candidate of [
    undefined, pixivThumb, pixivOriginal.replace('_p1', '_p0'), pixivOriginal.replace('98765', '44444'),
    pixivOriginal.replace('https:', 'http:'), pixivOriginal.replace('i.pximg.net', 'other.test'),
  ]) {
    request.mock.resetCalls();
    await assert.rejects(downloadImage(pixivThumb, pixivPage), /第 2 张/);
    assert.equal(request.mock.callCount(), 1);
  }
});

test('从 Pixiv 第二张拖整组时只查询一次，保留页序和原始格式，逐张下载无需再次查询', async (t) => {
  const endpoint = 'https://www.pixiv.net/ajax/illust/98765/pages';
  const originals = [pixivOriginal.replace('p1.png', 'p0.jpg'), pixivOriginal, pixivOriginal.replace('p1.png', 'p2.webp')];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.credentials]);
    assert.equal(options.redirect, 'error');
    return url === endpoint ? Response.json({ error: false, body: originals.map((original) => ({ urls: { original } })) }) : image();
  });
  const pages = await pixivPages(pixivThumb, pixivPage);
  assert.deepEqual(pages, originals);
  assert.deepEqual(calls, [[endpoint, 'include']]);
  for (const page of pages) await downloadImage(page, pixivPage);
  assert.deepEqual(calls, [[endpoint, 'include'], ...originals.map((url) => [url, 'omit'])]);
});

test('Pixiv 整组校验覆盖所有页，拒绝缺页、错页、预览图、错作品和外部地址，单张只校验所选页', async (t) => {
  const first = pixivOriginal.replace('p1', 'p0');
  const second = { urls: { original: pixivOriginal } };
  let body;
  const request = t.mock.method(globalThis, 'fetch', async (url) => url === pixivOriginal ? image() : Response.json({ body }));
  for (body of [
    [], [{ urls: { original: first } }], [null, second], [second, second],
    [{ urls: { original: pixivThumb.replace('p1', 'p0') } }, second],
    [{ urls: { original: first.replace('98765', '44444') } }, second],
    [{ urls: { original: first.replace('i.pximg.net', 'i.pximg.net.example.com') } }, second],
  ]) {
    request.mock.resetCalls();
    await assert.rejects(pixivPages(pixivOriginal, pixivPage), /第 [12] 张/);
    assert.equal(request.mock.callCount(), 1);
  }
  body = [null, second];
  assert.equal((await downloadImage(pixivThumb, pixivPage)).type, 'image/png');
});

test('非 Pixiv 插画不能触发整组请求，作品查询失败时不尝试下载缩略图', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }));
  for (const src of [xThumb, pixivOriginal.replace('_p1', '_ugoira0'), 'https://example.test/98765_p1.jpg']) {
    await assert.rejects(pixivPages(src, pixivPage), /无法识别/);
  }
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(pixivPages(pixivThumb, 'https://example.test/'), /403/);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(request.mock.calls[0].arguments[1].credentials, 'omit');
});

test('拒绝访问、限流、返回登录页或空文件时不再下载缩略图', async (t) => {
  let response;
  const request = t.mock.method(globalThis, 'fetch', async () => response);
  for (response of [
    new Response(null, { status: 403 }), new Response(null, { status: 429 }),
    new Response('<html>login</html>'), new Response(null, { headers: { 'Content-Type': 'image/jpeg' } }),
  ]) {
    request.mock.resetCalls();
    await assert.rejects(downloadImage(xThumb), /原图/);
    assert.equal(request.mock.callCount(), 1);
  }
});

test('其他网站保留原始 URL、查询参数与来源页', async (t) => {
  const src = 'https://example.test/media/other.jpg?name=small&token=abc';
  const request = t.mock.method(globalThis, 'fetch', async () => image());
  const file = await downloadImage(src);
  assert.equal(file.type, 'image/png');
  assert.equal(request.mock.calls[0].arguments[0], src);
  assert.equal(sourcePage(src, 'https://example.test/', pixivPage), 'https://example.test/');
});
