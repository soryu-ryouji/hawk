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
  async function summary(pattern, timeout) {
    await waitUntil(() => worker.evaluate(() => summaries.length), '没有整组结果通知', timeout);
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

  // 两帖的 19 位 ID 仅末位不同。页面只显示首图，内层组件数据不全，完整顺序只在 TweetDetail 里。
  const albumId = '1840000000000000001';
  const neighborId = '1840000000000000002';
  const album = 'https://x.com/artist/status/' + albumId;
  const neighbor = 'https://x.com/artist/status/' + neighborId;
  const photos = 'https://pbs.twimg.com/media/';
  function photoEntry(id, files) {
    const media = files.map((file, index) => ({
      type: 'photo', media_url_https: photos + file, expanded_url: `https://x.com/artist/status/${id}/photo/${index + 1}`,
    }));
    const result = { __typename: 'Tweet', rest_id: id, legacy: {
      id_str: id, entities: { media: media.slice(0, 1) }, extended_entities: { media },
    } };
    return { entryId: 'tweet-' + id, content: {
      entryType: 'TimelineTimelineItem', itemContent: { itemType: 'TimelineTweet', tweet_results: { result } },
    } };
  }
  async function saveAlbum(files) {
    const start = uploads.length;
    const count = files.length;
    const zone = await dragTo('.hawk-drop-group');
    assert.match(zone.text, new RegExp(`保存整组 · ${count} 项`));
    await summary(new RegExp(`${count} / ${count} 项`), Math.max(10_000, count * 1000));
    assert.deepEqual(await requests(), files.map((file) => {
      const [key, format] = file.split('.');
      return `${photos}${key}?format=${format}&name=orig`;
    }));
    assert.deepEqual(uploads.slice(start).map((item) => item.website), files.map((_, i) => album + '/photo/' + (i + 1)));
  }

  const firstFour = ['Album_A.png', 'Album_B.jpg', 'Album_C.jpg', 'Album_D.png'];
  const fullAlbum = [...firstFour];
  for (let n = 5; n <= 25; n++) fullAlbum.push(`Album_${n}.${n % 2 ? 'jpg' : 'png'}`);
  const graphUrl = 'https://x.com/i/api/graphql/GroupSmoke/TweetDetail';
  const nearby = `<article><a href="${neighbor}"><time>today</time></a>
    <a href="${neighbor}/photo/1"><img src="${photos}Neighbor?format=jpg&name=small"></a></article>`;
  for (const { url, files, loaded } of [
    { url: xPage, files: firstFour, loaded: 1 },
    { url: album, files: fullAlbum, loaded: 4 },
  ]) {
    const entries = [photoEntry(neighborId, ['Neighbor.jpg']), photoEntry(albumId, files)];
    await page.route(graphUrl, (route) => route.fulfill({ json: {
      data: { threaded_conversation_with_injections_v2: { instructions: [{ type: 'TimelineAddEntries', entries }] } },
    } }), { times: 1 });
    await open(url, `<article><a href="${album}"><time>today</time></a>
      <a href="${album}/photo/1"><img id="source" src="${photos}Album_A?format=webp&name=small"></a></article>
      ${url === xPage ? nearby : ''}`);
    const media = entries[1].content.itemContent.tweet_results.result.legacy.extended_entities.media.slice(0, loaded);
    await page.locator('#source').evaluate(async (image, { albumId, graphUrl, media }) => {
      media[0].media_url_https = image.src;
      image.__reactFiber$mock = { memoizedProps: { tweet: { id_str: albumId, entities: { media } } } };
      await (await fetch(graphUrl)).json();
    }, { albumId, graphUrl, media });
    await saveAlbum(files);
    console.log(`PASS  X 从首图拖动整组，组件仅有 ${loaded} 张时按 TweetDetail 保存同帖 ${files.length} 张原图，不混入邻帖`);
  }

  // 轮播只挂载首图。预览清晰度和列表长度在按下后变化，已有 20 项时也要重新核对。
  for (const [loaded, slides] of [[2, fullAlbum.slice(0, 7)], [20, fullAlbum]]) {
    await open(album, `<article><a href="${album}"><time>today</time></a>
      <div data-testid="tweetPhoto"><a href="${album}/photo/1" draggable="false">
        <img id="source" draggable="false" src="${photos}Album_A?format=webp&name=small">
      </a></div></article>`);
    const result = photoEntry(albumId, slides).content.itemContent.tweet_results.result;
    await page.locator('#source').evaluate((image, { result, loaded }) => {
      const all = result.legacy.extended_entities.media;
      const props = { tweet: { rest_id: result.rest_id, media_entities2: all.slice(0, loaded) } };
      image.__reactFiber$mock = { memoizedProps: props };
      image.addEventListener('pointerdown', () => {
        props.mediaItems = all;
        image.src = image.src.replace('small', 'large');
      }, { once: true });
    }, { result, loaded });
    await saveAlbum(slides);
    console.log(`PASS  X 轮播仅挂载首图，按下时 ${loaded} 项，预览更换清晰度后整组按顺序保存 ${slides.length} 项`);
  }

  // 只有 DOM。中间各图按页码倒序排列，超过 20 的链接也须参与排序，最后一张没有链接。
  const numbers = Array.from({ length: 31 }, (_, i) => i + 1);
  const gallery = [1, ...numbers.slice(1, -1).reverse(), numbers.length].map((n) => {
    const image = `<img ${n === 1 ? 'id="source"' : ''} src="${photos}Gallery_${n}?format=jpg&name=small">`;
    return n === numbers.length ? `<div>${image}</div>` : `<a href="${album}/photo/${n}">${image}</a>`;
  });
  await open(album, `<article><a href="${album}"><time>today</time></a>${gallery.join('')}</article>`);
  await saveAlbum(numbers.map((n) => `Gallery_${n}.jpg`));
  console.log(`PASS  X 仅按页面链接整理 ${numbers.length} 张乱序图片，补齐末项序号并逐张保留来源`);

  // 组件只给出 20 张预览。页面链接不能确认所有新增项时，不把无关图片拼入现有列表。
  const previews = numbers.slice(0, 20).map((n) => `Gallery_${n}.jpg`);
  await page.locator('#source').evaluate((image, tweet) => {
    image.__reactFiber$mock = { memoizedProps: { tweet } };
  }, photoEntry(albumId, previews).content.itemContent.tweet_results.result);
  await startDrag();
  const [partial] = await dom.wait('.hawk-drop-group');
  assert.match((await dom.details(partial)).text, /保存整组 · 20 项/);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await page.locator('article > div > img').evaluate((image, href) => {
    const link = document.createElement('a');
    link.href = href;
    image.replaceWith(link);
    link.append(image);
  }, album + '/photo/' + numbers.length);
  await saveAlbum(numbers.map((n) => `Gallery_${n}.jpg`));
  console.log('PASS  X 组件只有 20 张预览，全部页码确认属于同帖后按页面列表保存 31 张');

  // 内层组件仅有第三张，页面中实际挂载了乱序的三张图。不要从首张的链接推断其他格的序号。
  const tiles = [3, 1, 2].map((n) =>
    `<a href="${album}/photo/${n}"><img ${n === 3 ? 'id="source"' : ''} src="${photos}Tile_${n}?format=jpg&name=small"></a>`);
  await open(album, `<article>${tiles.join('')}
    <a href="${neighbor}/photo/4"><img src="${photos}Wrong.jpg"></a>
    <div data-testid="quoteTweet"><img src="${photos}Quote.jpg"></div></article>`);
  await page.locator('#source').evaluate((image, id) => {
    image.__reactFiber$mock = { memoizedProps: { tweet: { id_str: id, entities: {
      media: [{ type: 'photo', media_url_https: image.src }],
    } } } };
  }, albumId);
  assert.match((await dragTo('.hawk-drop-group')).text, /保存整组 · 3 项/);
  await summary(/3 \/ 3 项/);
  assert.deepEqual(await requests(), [1, 2, 3].map((n) => photos + 'Tile_' + n + '?format=jpg&name=orig'));
  assert.deepEqual(uploads.slice(-3).map((item) => item.website), [1, 2, 3].map((n) => album + '/photo/' + n));
  console.log('PASS  X 从第三张起拖时以同帖图片补充单张组件，按链接页码保存且排除相邻帖和引用帖');

  await open(album + '/photo/2', `<img id="source" src="${photos}Album_B?format=jpg&name=small">`);
  await page.locator('#source').evaluate((image, tweet) => {
    image.addEventListener('pointerdown', () => {
      image.__reactFiber$mock = { memoizedProps: { tweet } };
    }, { once: true });
  }, photoEntry(albumId, firstFour).content.itemContent.tweet_results.result);
  assert.match((await dragTo('.hawk-drop-group')).text, /保存整组 · 4 项/);
  await summary(/4 \/ 4 项/);
  assert.equal((await requests()).length, 4);
  assert.deepEqual(uploads.slice(-4).map((item) => item.website), [1, 2, 3, 4].map((n) => album + '/photo/' + n));
  console.log('PASS  X 独立看图页按下鼠标后才加载列表，展开面板时仍可选择整组');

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
