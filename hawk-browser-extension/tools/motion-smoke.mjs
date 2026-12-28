import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { zipSync } from 'fflate';

// 使用扩展的真实播放器脚本、GIF 编码器和上传链路，网络只返回本地样本。
export async function testMotion({ page, dom, getWorker, uploads, waitUntil, dragTo, collectPage }) {
  const video = await readFile(new URL('../../hawk-daemon/internal/api/testdata/frame.mp4', import.meta.url));
  const frames = (await page.evaluate(() => ['red', 'blue'].map((color) => {
    const canvas = document.createElement('canvas');
    canvas.width = 180;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL().split(',')[1];
  }))).map((frame) => Buffer.from(frame, 'base64'));
  const zip = zipSync({ '000000.png': frames[0], '000001.png': frames[1] });
  const poster = 'https://pbs.twimg.com/ext_tw_video_thumb/12345/pu/img/cover.jpg?name=small';
  const gif = 'https://pbs.twimg.com/tweet_video_thumb/Gif-1.jpg';
  const mp4 = 'https://video.twimg.com/ext_tw_video/12345/pu/vid/avc1/1280x720/hd.mp4?tag=14';
  const gifMp4 = 'https://video.twimg.com/tweet_video/Gif-1.mp4';
  const pixivVideo = 'https://i.pximg.net/img-video/123.mp4';
  const ugoira = 'https://i.pximg.net/c/250x250_80_a2/img-master/img/2022/09/04/23/54/19/101003492_square1200.jpg';
  const archive = 'https://i.pximg.net/img-zip-ugoira/img/2022/09/04/23/54/19/101003492_ugoira1920x1080.zip';
  const metadata = 'https://www.pixiv.net/ajax/illust/101003492/ugoira_meta';
  const post = 'https://x.com/artist/status/98765';
  const art = 'https://www.pixiv.net/artworks/101003492';
  const worker = await getWorker();
  await worker.evaluate(({ video, zip, metadata, archive, mp4, gifMp4, pixivVideo }) => {
    const localFetch = globalThis.fetch;
    globalThis.downloads = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (!url.startsWith('https://')) return localFetch(input, init);
      downloads.push(url);
      if ([mp4, gifMp4, pixivVideo].includes(url)) return new Response(new Uint8Array(video), { headers: { 'Content-Type': 'video/mp4' } });
      if (url === metadata) return Response.json({ body: { originalSrc: archive, frames: [
        { file: '000000.png', delay: 125 }, { file: '000001.png', delay: 125 },
      ] } });
      if (url === archive) return new Response(new Uint8Array(zip));
      return new Response(null, { status: 403 });
    };
  }, { video: [...video], zip: [...zip], metadata, archive, mp4, gifMp4, pixivVideo });
  let html;
  await page.route('https://**/*', (route) => {
    if (route.request().isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: html });
    if ([poster, gif, ugoira].includes(route.request().url())) return route.fulfill({ contentType: 'image/png', body: frames[0] });
    return route.abort();
  });
  async function open(url, body) {
    await page.mouse.move(10, 10);
    html = '<!doctype html><body style="margin:80px">' + body;
    await page.goto(url, { waitUntil: 'load' });
  }
  async function save(action, website) {
    const count = uploads.length;
    await action();
    await waitUntil(() => uploads.length === count + 1, '未收到媒体上传 ' + website);
    const item = uploads[count];
    assert.equal(item.website, website);
    return item.media;
  }
  const click = () => dom.click('.hawk-save');
  await open('https://x.com/home', `<article><a href="${post}"><time>Today</time></a>
    <div data-testid="videoPlayer" style="position:relative;width:300px;height:200px">
      <video width="300" height="200" src="blob:https://x.com/player" poster="${poster}" preload="none"></video>
      <div id="source" style="position:absolute;inset:0"></div>
    </div><img src="${poster}"></article>`);
  await page.locator('video').evaluate((element, url) => {
    const variants = [
      { url: url.replace('12345', '54321'), bitrate: 5000000 },
      { url: url.replace('hd.mp4', 'low.mp4'), bitrate: 200000 },
      { url, bitrate: 2000000 },
    ];
    element.__reactFiber$mock = { return: { memoizedProps: { tweet: { extended_entities: { media: [{ video_info: { variants } }] } } } } };
  }, mp4);
  await page.locator('#source').hover();
  await dom.wait('.hawk-save');
  assert.deepEqual(await worker.evaluate(() => downloads), []);
  assert.deepEqual(await save(click, post), video);
  assert.deepEqual(await save(() => dragTo('.hawk-drop-zone'), post), video);
  await collectPage();
  await dom.wait('.destination:enabled');
  assert.equal((await dom.all('.images button')).length, 1, '封面与播放器应合并');
  await dom.click('.all');
  assert.deepEqual(await save(() => dom.click('.save'), post), video);
  assert.deepEqual(await worker.evaluate(() => downloads), [mp4, mp4, mp4]);
  console.log('PASS  X 播放器覆盖层、blob、拖拽和批量保存，上传匹配封面的高码率 MP4');

  // X 用铺满画面的透明按钮切换播放，实际 video 可能不接收指针事件。
  await open(post, `<article><div style="position:relative;width:300px;height:200px">
    <video width="300" height="200" src="blob:https://x.com/player" poster="${poster}"
      style="pointer-events:none" preload="none"></video>
    <div data-press-control style="position:absolute;inset:0">
      <button id="source" style="position:absolute;inset:0 0 40px"
        onclick="this.dataset.clicked='true'"></button>
      <button id="mute" style="position:absolute;right:0;bottom:0;width:36px;height:36px">静音</button>
      <div role="slider" style="position:absolute;left:0;bottom:0;width:240px;height:20px"></div>
    </div></div></article>`);
  await page.locator('video').evaluate((element, url) => {
    element.__reactFiber$mock = { return: { memoizedProps: { progressiveSrc: url } } };
  }, mp4);
  const surface = page.locator('#source');
  await surface.click();
  assert.equal(await surface.getAttribute('data-clicked'), 'true', '普通点击应交给播放器');
  await surface.evaluate((button) => delete button.dataset.clicked);
  for (const selector of ['#mute', '[role="slider"]']) {
    await page.locator(selector).hover();
    await page.mouse.down();
    await page.mouse.move(180, 180, { steps: 12 });
    assert.equal((await dom.all('.hawk-drop-panel')).length, 0, '拖动控件不应打开面板');
    await page.mouse.up();
  }
  assert.deepEqual(await save(() => dragTo('.hawk-drop-zone'), post), video);
  assert.equal(await surface.getAttribute('data-clicked'), null, '拖动不应切换播放');
  console.log('PASS  X 全画面播放按钮可拖动保存，保留单击、静音按钮和进度条操作');

  await open(post, `<article style="font:16px/20px monospace">
    <div data-testid="tweetText">This text in the post should still be selectable.</div>
    <div style="position:relative;width:300px;height:200px">
      <div data-testid="videoPlayer">
        <video width="300" height="200" style="pointer-events:none" src="${mp4}" preload="none"></video>
        <div id="source" style="position:absolute;inset:0;overflow:hidden;user-select:text">${'video overlay '.repeat(30)}</div>
      </div>
    </div>
  </article>`);
  const selectedText = () => page.evaluate(() => getSelection().toString());
  async function selectText(selector, distance) {
    const { x, y, height } = await page.locator(selector).boundingBox();
    await page.mouse.move(x + 10, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + 10 + distance, y + height / 2, { steps: 10 });
    await page.mouse.up();
  }
  await page.locator('#source').hover();
  await dom.wait('.hawk-save');
  await selectText('#source', 60);
  assert.equal(await selectedText(), '', '从视频起拖时，在出现面板之前也不应选中文字');
  await selectText('[data-testid="tweetText"]', 180);
  assert.match(await selectedText(), /text in the post/, '正文依然可以选择');
  await page.locator('#source').evaluate((layer) => {
    // 播放器与文字层有独立的包装元素，按下时鼠标落在已有选区中。
    layer.parentElement.after(layer);
    getSelection().selectAllChildren(layer);
    document.addEventListener('dragstart', () => { document.body.dataset.dragged = 'true'; });
  });
  const selection = await selectedText();
  assert.match(selection, /video overlay/);
  assert.deepEqual(await save(() => dragTo('.hawk-drop-zone'), post), video);
  assert.equal(await selectedText(), selection, '不应清除已有选区');
  assert.equal(await page.locator('body').getAttribute('data-dragged'), null, '不应拖出原生文本副本');
  await selectText('[data-testid="tweetText"]', 180);
  assert.match(await selectedText(), /text in the post/, '保存后应能重新选择正文');
  console.log('PASS  X 从视频起拖不选中文字或拖走已有选区，正文仍可选中');

  await open('https://x.com/home', `<article style="display:flex">
    <video width="300" height="200" src="${gifMp4}" preload="none"></video>
    <div style="position:relative;width:300px;height:200px">
      <div data-testid="videoPlayer"><video width="300" height="200" src="${mp4}" preload="none"></video></div>
      <a id="source" href="${post}/video/2" style="position:absolute;inset:0"></a>
    </div></article>`);
  assert.deepEqual(await save(() => dragTo('.hawk-drop-zone'), post + '/video/2'), video);
  assert.equal(await worker.evaluate(() => downloads.at(-1)), mp4);
  assert.equal(page.url(), 'https://x.com/home');
  console.log('PASS  X 透明链接与播放器同级时拖动只保存指针下的视频');

  await open(post, `<div data-testid="videoComponent" style="position:relative;width:300px;height:200px">
    <img width="300" height="200" src="${poster}" style="pointer-events:none">
    <button id="source" style="position:absolute;inset:0"></button>
  </div>`);
  await page.locator('img').evaluate((element, url) => {
    element.__reactFiber$mock = { return: { memoizedProps: { downloadUrl: url } } };
  }, mp4);
  assert.deepEqual(await save(() => dragTo('.hawk-drop-zone'), post), video);
  assert.equal(await worker.evaluate(() => downloads.at(-1)), mp4);
  console.log('PASS  X 仅显示封面时从覆盖按钮起拖，上传匹配的 MP4');

  await open(post, `<img id="source" src="${gif}">`);
  await page.locator('#source').hover();
  assert.deepEqual(await save(click, post), video);
  assert.equal(await worker.evaluate(() => downloads.at(-1)), gifMp4);
  await open(post, `<img id="source" src="${poster}">`);
  const before = uploads.length;
  const requests = await worker.evaluate(() => downloads.length);
  await page.locator('#source').hover();
  await click();
  await waitUntil(async () => (await dom.details((await dom.wait('.hawk-save'))[0])).text === '重试', '缺少视频时未提示重试');
  assert.equal(uploads.length, before);
  assert.equal(await worker.evaluate(() => downloads.length), requests);
  console.log('PASS  X GIF 保留 MP4，找不到视频时不上传封面');

  await open(art, `<main><figure><canvas id="source" width="300" height="200"></canvas></figure></main>`);
  await page.locator('#source').hover();
  const encoded = await save(click, art);
  assert.equal(encoded.subarray(0, 6).toString(), 'GIF89a');
  const result = await page.evaluate(async (data) => {
    const decoder = new ImageDecoder({ type: 'image/gif', data: new Uint8Array(data) });
    await decoder.tracks.ready;
    const durations = [];
    for (let i = 0; i < decoder.tracks.selectedTrack.frameCount; i++) {
      const { image } = await decoder.decode({ frameIndex: i });
      durations.push(image.duration / 1000);
      image.close();
    }
    return { durations, loop: decoder.tracks.selectedTrack.repetitionCount === Infinity };
  }, [...encoded]);
  assert.deepEqual(result, { durations: [130, 120], loop: true });
  await open('https://www.pixiv.net/', `<a href="${art}"><img id="source" src="${ugoira}"></a>`);
  assert.deepEqual(await save(() => page.locator('#source').click({ button: 'right', modifiers: ['Alt'] }), art), encoded);
  assert.deepEqual(await worker.evaluate(() => downloads.slice(-4)), [metadata, archive, metadata, archive]);
  await open(art, `<video width="300" height="200" src="${pixivVideo}" preload="none"></video>`);
  await page.locator('video').hover();
  assert.deepEqual(await save(click, art), video);
  console.log('PASS  Pixiv 列表与画布保存循环 GIF，实际解码两帧共 250 ms，视频直链保存 MP4');

  await testProgress({ page, worker, dom, uploads, waitUntil, dragTo, collectPage, open, post, mp4, video });
}

async function testProgress({ page, worker, dom, uploads, waitUntil, dragTo, collectPage, open, post, mp4, video }) {
  await open(post, `<video id="source" width="300" height="200" src="${mp4}" preload="none"></video>`);
  const before = uploads.length;
  const half = video.length / 2;
  // 分别控制下载后半段与桌面端回执。文件仍通过真实 multipart 请求发送到临时服务。
  await worker.evaluate(({ mp4, video, half }) => {
    const original = globalThis.fetch;
    const transfer = globalThis.progressTest = { restore: () => { globalThis.fetch = original; } };
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === mp4) {
        const headers = { 'Content-Type': 'video/mp4' };
        if (!transfer.unknown) headers['Content-Length'] = String(video.length);
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(video.slice(0, half)));
            transfer.finish = () => {
              if (transfer.unknown) return controller.error(new Error('下载中断'));
              controller.enqueue(new Uint8Array(video.slice(half)));
              controller.close();
            };
          },
        });
        return new Response(body, { headers });
      }
      const response = await original(input, init);
      if (url.endsWith('/integration/v1/items')) await new Promise((resolve) => { transfer.confirm = resolve; });
      return response;
    };
  }, { mp4, video: [...video], half });

  async function card(pattern) {
    let text;
    await waitUntil(async () => {
      const [node] = await dom.all('.hawk-progress');
      if (!node) return false;
      const details = await dom.details(node);
      text = details.text;
      return details.width > 0 && details.height > 0 && pattern.test(text);
    }, '进度卡片未显示 ' + pattern);
    return text;
  }
  try {
    await dragTo('.hawk-drop-zone');
    assert.match(await card(/50\s*%/), /下载/);
    await dom.wait('.hawk-progress progress[value="50"]:not([hidden])');
    assert.equal(uploads.length, before, '下载未完成时不应上传');
    // 中途打开扩展弹窗也能看到已有任务，切回网页仍在收取进度。
    const popup = await page.context().newPage();
    await popup.goto(new URL('/popup.html', worker.url()).href);
    await popup.locator('#progress progress[value="50"]').waitFor();
    await worker.evaluate(() => progressTest.finish());
    await waitUntil(() => worker.evaluate(() => !!progressTest.confirm), '未收到入库请求');
    await popup.locator('#progress [data-stage="save"]').waitFor();
    await popup.close();
    await page.bringToFront();
    assert.doesNotMatch(await card(/入库/), /已保存|失败|%/);
    await dom.wait('.hawk-progress progress:not([value]):not([hidden])');
    assert.deepEqual(uploads[before].media, video);
    await worker.evaluate(() => progressTest.confirm());
    await card(/已保存/);
    await waitUntil(async () => !(await dom.all('.hawk-progress')).length, '成功后进度卡片没有自动关闭');
    console.log('PASS  X 下载一半显示 50%，入库等待回执，成功后自动关闭进度卡片');

    await worker.evaluate(() => { progressTest.unknown = true; });
    await dragTo('.hawk-drop-zone');
    const unknown = await card(new RegExp(half + '\\s*(B|字节)'));
    assert.match(unknown, /下载/);
    assert.doesNotMatch(unknown, /%/);
    await dom.wait('.hawk-progress progress:not([value]):not([hidden])');
    await worker.evaluate(() => progressTest.finish());
    assert.doesNotMatch(await card(/失败/), /已保存/);
    assert.equal(uploads.length, before + 1, '中断的下载不能上传半个文件');
    console.log('PASS  X 未知长度只显示已下载字节，下载中断显示失败');

    await dom.click('.hawk-progress button');
    await worker.evaluate(() => { progressTest.unknown = false; delete progressTest.confirm; });
    await collectPage();
    await dom.wait('.destination:enabled');
    await dom.click('.all');
    await dom.click('.save');
    await waitUntil(async () => {
      const [label] = await dom.all('.images [data-batch]');
      return label && (await dom.details(label)).text.includes('50%');
    }, '批量保存的素材未显示实时进度');
    assert.equal((await dom.all('.hawk-progress')).length, 0);
    await worker.evaluate(() => progressTest.finish());
    await waitUntil(() => worker.evaluate(() => !!progressTest.confirm), '等待批量保存入库超时');
    await worker.evaluate(() => progressTest.confirm());
    await waitUntil(async () => !(await dom.all('.images [data-batch]')).length, '批量保存进度未清理');
    assert.equal(uploads.length, before + 2);
    console.log('PASS  保存中打开弹窗能同步任务，批量保存进度显示在对应的素材上');
  } finally {
    await worker.evaluate(() => {
      progressTest.restore();
      delete globalThis.progressTest;
    });
  }
}
