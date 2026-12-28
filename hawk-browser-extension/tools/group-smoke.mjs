import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export async function testGroups({ page, dom, getWorker, uploads, waitUntil, startDrag, dragTo, search, artifactRoot, switchLibrary }) {
  const worker = await getWorker();
  const mp4 = await readFile(new URL('../../hawk-daemon/internal/api/testdata/frame.mp4', import.meta.url));
  const xPage = 'https://x.com/home';
  const post = 'https://x.com/artist/status/8888';
  const photo = 'https://pbs.twimg.com/media/Photo?format=jpg&name=small';
  const gif = 'https://pbs.twimg.com/tweet_video_thumb/Loop.jpg';
  const poster = 'https://pbs.twimg.com/ext_tw_video_thumb/12345/pu/img/cover.jpg';
  const video = 'https://video.twimg.com/ext_tw_video/12345/pu/vid/avc1/1280x720/hd.mp4';
  const pixiv = 'https://www.pixiv.net/';
  const art = pixiv + 'artworks/77754649';
  const thumb = 'https://i.pximg.net/c/540x540_70/img-master/img/2019/11/11/00/00/14/77754649_p1_master1200.jpg';
  const pages = pixiv + 'ajax/illust/77754649/pages';
  const originals = [0, 1, 2].map((index) => `https://i.pximg.net/img-original/img/2019/11/11/00/00/14/77754649_p${index}.${index === 1 ? 'png' : 'jpg'}`);
  const preview = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
  let html;
  await page.route('https://**/*', (route) => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: 'text/html', body: html })
    : route.fulfill({ contentType: 'image/png', body: preview }));
  await worker.evaluate(({ mp4, preview, pages, originals }) => {
    const localFetch = globalThis.fetch;
    globalThis.groupRequests = [];
    globalThis.summaries = [];
    chrome.notifications.create = async (options) => { summaries.push(options.message); };
    globalThis.fetch = async (input, init) => {
      if (!String(input).startsWith('https://')) return localFetch(input, init);
      groupRequests.push(input);
      if (input === pages) return Response.json({ body: originals.map((original) => ({ urls: { original } })) });
      if (input === globalThis.failUrl) return new Response(null, { status: 403 });
      if (input === globalThis.holdUrl) await new Promise((resolve) => { globalThis.releaseGroup = resolve; });
      const isVideo = input.startsWith('https://video.twimg.com/');
      return new Response(new Uint8Array(isVideo ? mp4 : preview), { headers: { 'Content-Type': isVideo ? 'video/mp4' : 'image/png' } });
    };
  }, { mp4: [...mp4], preview: [...preview], pages, originals });
  async function open(url, body) {
    html = '<!doctype html><body style="margin:80px;background:#eee"><style>#source{width:280px;height:180px}</style>' + body;
    await page.mouse.move(10, 10);
    await page.goto(url, { waitUntil: 'load' });
  }
  async function shiftDrop(selector) {
    await page.keyboard.down('Shift');
    try { await dragTo(selector); } finally { await page.keyboard.up('Shift'); }
  }
  const requests = () => worker.evaluate(() => groupRequests.splice(0));
  async function summary(pattern) {
    await waitUntil(() => worker.evaluate(() => summaries.length), '没有整组结果通知');
    const results = await worker.evaluate(() => summaries.splice(0));
    assert.equal(results.length, 1);
    assert.match(results[0], pattern);
  }

  // 帖子只挂载了一个视频，另外两项只在当前帖的数据里。
  await open(xPage, `<article><a href="${post}"><time>today</time></a>
    <div data-testid="videoPlayer" style="position:relative;width:280px;height:180px">
      <video poster="${poster}" width="280" height="180" preload="none" src="blob:https://x.com/movie"></video>
      <div id="source" style="position:absolute;inset:0"></div>
    </div></article>`);
  await page.locator('video').evaluate((element, { photo, poster, video, gif }) => {
    const media = [{ type: 'photo', media_url_https: photo }, { type: 'video', media_url_https: poster,
      video_info: { variants: [{ url: video, bitrate: 2000 }] } }, { type: 'animated_gif', media_url_https: gif }];
    element.__reactFiber$mock = { memoizedProps: { tweet: { id_str: '8888', extended_entities: { media } } } };
  }, { photo, poster, video, gif });
  const before = uploads.length;
  const zone = await dragTo('.hawk-drop-group');
  assert.match(zone.text, /保存整组 · 3 项/);
  await summary(/3 \/ 3 项/);
  assert.deepEqual(uploads.slice(before).map((item) => item.website), [post + '/photo/1', post + '/video/2', post + '/video/3']);
  assert.deepEqual(await requests(), [photo.replace('small', 'orig'), video, 'https://video.twimg.com/tweet_video/Loop.mp4']);
  console.log('PASS  X 从播放器覆盖层拖一次，保存同帖未渲染的照片、选中视频和 GIF，仅发一条通知');

  await open(xPage, `<article><a href="${post}/photo/1"><img id="source" src="${photo}"></a>
    <img src="${photo.replace('small', 'large')}"><img src="${gif}">
    <div data-testid="quoteTweet"><img src="${photo.replace('Photo', 'Quote')}"></div>
    <img src="https://pbs.twimg.com/profile_images/1/a.jpg"></article>
    <article><img src="${photo.replace('Photo', 'Other')}"></article>`);
  await shiftDrop('.hawk-drop-row[data-path="图库/项目 16"]');
  await summary(/2 \/ 2 项/);
  assert.deepEqual(await requests(), [photo.replace('small', 'orig'), 'https://video.twimg.com/tweet_video/Loop.mp4']);
  assert(uploads.slice(-2).every((item) => item.folderPath === '图库/项目 16'));
  await dragTo('.hawk-drop-zone');
  await summary(/已保存到/);
  assert.deepEqual(await requests(), [photo.replace('small', 'orig')]);
  // 底部空间不足时面板会向上展开，快速松手不能意外触发整组。
  await page.locator('#source').evaluate((image) => { image.style.cssText = 'position:fixed;bottom:60px;left:700px'; });
  await startDrag();
  await dom.wait('.hawk-drop-zone.hawk-drop-over');
  await page.mouse.up();
  await summary(/已保存到/);
  assert.deepEqual(await requests(), [photo.replace('small', 'orig')]);
  console.log('PASS  X 页面分组排除重复预览、引用帖、相邻帖和头像，Shift 投到最近目录，普通投放仍只保存单项');

  await open(pixiv, `<a href="${art}"><img id="source" src="${thumb}" draggable="false"></a>`);
  await startDrag();
  await dom.wait('.hawk-drop-row');
  await page.screenshot({ path: path.join(artifactRoot, 'ui-smoke-group.png') });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.deepEqual(await requests(), [], '取消整组拖动不应读取 Pixiv 页列表');
  await shiftDrop('.hawk-drop-choose');
  await dom.wait('.folder-picker[data-ready="true"]');
  await search('图库/项目 1200');
  await dom.click('.folder-row[data-path="图库/项目 1200"]');
  await summary(/3 \/ 3 项/);
  assert.deepEqual(await requests(), [pages, ...originals]);
  assert(uploads.slice(-3).every((item) => item.folderPath === '图库/项目 1200' && item.website === art));
  console.log('PASS  Pixiv 从第 2 页投到搜索目录，一次读取页列表，逐页下载原图，Esc 取消不发起下载');

  await worker.evaluate((url) => { globalThis.failUrl = url; }, originals[1]);
  const previous = uploads.length;
  await shiftDrop('.hawk-drop-create');
  await dom.wait('.hawk-drop-create-input');
  await page.keyboard.type('整组收藏');
  await page.keyboard.press('Enter');
  await summary(/2 \/ 3 项.*第 2 项.*403/);
  assert.deepEqual(await requests(), [pages, ...originals]);
  assert.equal(uploads.length, previous + 2);
  assert(uploads.slice(-2).every((item) => item.folderPath === '整组收藏'));
  await worker.evaluate((url) => { globalThis.holdUrl = url; globalThis.failUrl = undefined; }, originals[1]);
  await dragTo('.hawk-drop-group');
  await waitUntil(() => worker.evaluate(() => !!globalThis.releaseGroup), '等待第二张请求超时');
  const [progress] = await dom.wait('.hawk-progress[data-stage="prepare"]');
  assert.match((await dom.details(progress)).text, /第 2 \/ 3 项/);
  await dom.click('.hawk-progress[data-stage="prepare"] button');
  assert.equal((await dom.all('.hawk-progress[data-stage="prepare"]')).length, 0);
  switchLibrary();
  await worker.evaluate(() => globalThis.releaseGroup());
  await summary(/1 \/ 3 项.*素材库已切换/);
  assert.deepEqual(await requests(), [pages, originals[0], originals[1]]);
  assert.equal(uploads.length, previous + 3);
  console.log('PASS  整组新建目录，失败后继续其余项并汇总，切库后停止且不写入新库');
}
