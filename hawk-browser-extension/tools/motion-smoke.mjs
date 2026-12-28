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

  await open(post, `<img id="source" src="${gif}">`);
  await page.locator('#source').hover();
  assert.deepEqual(await save(click, post), video);
  assert.equal(await worker.evaluate(() => downloads.at(-1)), gifMp4);
  await open(post, `<img id="source" src="${poster}">`);
  const before = uploads.length;
  await page.locator('#source').hover();
  await click();
  await waitUntil(async () => (await dom.details((await dom.wait('.hawk-save'))[0])).text === '重试', '缺少视频时未提示重试');
  assert.equal(uploads.length, before);
  assert.equal(await worker.evaluate(() => downloads.length), 4);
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
}
