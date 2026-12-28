import assert from 'node:assert/strict';

// 页面只加载小图，后台下载与页面分开模拟，实际上传仍经过原有 multipart 测试服务。
export async function testTimeline({ context, page, dom, getWorker, uploads, waitUntil, dragTo, collectPage }) {
  const xPage = 'https://x.com/home';
  const xThumb = 'https://pbs.twimg.com/media/TestPhoto123?format=png&name=small';
  const pixivPage = 'https://www.pixiv.net/';
  const pixivThumb = 'https://i.pximg.net/c/250x250_80_a2/img-master/img/2026/01/02/03/04/05/123456789_p1_square1200.jpg';
  const pixivOriginal = 'https://i.pximg.net/img-original/img/2026/01/02/03/04/05/123456789_p1.png';
  const [thumb, original] = (await page.evaluate(() => [300, 1500].map((width) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = width * 2 / 3;
    canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL().split(',')[1];
  }))).map((base64) => Buffer.from(base64, 'base64'));
  assert(original.length > thumb.length);

  const pixivVariant = pixivThumb.replace('250x250_80_a2', '540x540_70').replace('square1200', 'master1200');
  await context.route('https://**/*', (route) => {
    const url = route.request().url();
    if ([xThumb, pixivThumb, pixivVariant].includes(url)) return route.fulfill({ contentType: 'image/png', body: thumb });
    if (url !== xPage && url !== pixivPage) return route.abort();
    const src = url === xPage ? xThumb : pixivThumb;
    const link = url === xPage ? '/hawk/status/123456789/photo/1' : '/artworks/123456789';
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><body style="margin:80px"><a href="${link}"><img id="source" src="${src}" width="300" height="200"></a>
        ${url === pixivPage ? '<img width="200" height="144" src="' + pixivVariant + '">' : ''}`,
    });
  });
  // 扩展后台的跨域请求不一定经过页面路由，显式拦截，避免测试触及真实图床和登录态。
  const worker = await getWorker();
  await worker.evaluate(({ bytes, pixivOriginal }) => {
    const localFetch = globalThis.fetch;
    globalThis.downloads = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === '127.0.0.1' || url.protocol === 'chrome-extension:') return localFetch(input, init);
      downloads.push(url.href);
      if (url.origin === 'https://www.pixiv.net' && url.pathname === '/ajax/illust/123456789/pages') {
        return Response.json({ error: false, body: [
          { urls: { original: pixivOriginal.replace('_p1.png', '_p0.jpg') } },
          { urls: { original: pixivOriginal } },
        ] });
      }
      const xOriginal = url.origin === 'https://pbs.twimg.com' && url.pathname === '/media/TestPhoto123' &&
        url.searchParams.get('format') === 'png' && url.searchParams.get('name') === 'orig';
      if (!globalThis.denyOriginal && (xOriginal || url.href === pixivOriginal)) {
        return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'image/png' } });
      }
      return new Response(null, { status: 403 });
    };
  }, { bytes: [...original], pixivOriginal });

  const button = '.hawk-original-save';
  async function hover(url) {
    await page.mouse.move(10, 10);
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.locator('#source').hover();
    assert.equal((await dom.details((await dom.wait(button))[0])).text.trim(), '保存原图');
  }
  async function expectOriginal(save) {
    const before = uploads.length;
    const url = page.url();
    await save();
    await waitUntil(() => uploads.length === before + 1, '时间线原图未入库');
    assert.equal(uploads[before].bytes, original.length);
    assert.equal(uploads[before].website, url === xPage
      ? 'https://x.com/hawk/status/123456789/photo/1' : 'https://www.pixiv.net/artworks/123456789');
    assert.equal(page.url(), url, '保存不应打开详情页');
  }

  await hover(xPage);
  assert.deepEqual(await worker.evaluate(() => downloads), [], '悬停不应预取原图');
  await expectOriginal(() => dom.click(button));
  await expectOriginal(() => dragTo('.hawk-drop-zone'));
  // 部分 X 卡片使用与图片同级的透明链接。
  await page.locator('#source').evaluate((image) => {
    const link = image.parentElement;
    link.before(image);
    link.style.cssText = 'position:absolute;left:80px;top:80px;width:300px;height:200px';
  });
  await page.mouse.move(10, 10);
  await page.locator('a').hover();
  await expectOriginal(() => dom.click(button));
  await worker.evaluate(() => chrome.storage.local.set({ quickSave: true }));
  await expectOriginal(() => page.locator('a').click({ button: 'right', modifiers: ['Alt'] }));
  await hover(pixivPage);
  const xOriginal = xThumb.replace('name=small', 'name=orig');
  assert.deepEqual(await worker.evaluate(() => downloads), Array(4).fill(xOriginal), '悬停不应请求 Pixiv 作品信息');
  await expectOriginal(() => dom.click(button));
  await collectPage();
  await dom.wait('.destination:enabled');
  assert.equal((await dom.all('.images button')).length, 1, '同一张图的多个预览规格应合并');
  await dom.click('.images button');
  assert.equal((await dom.details((await dom.wait('.save'))[0])).text, '保存原图');
  await expectOriginal(() => dom.click('.save'));
  console.log('PASS  悬停不预取，点击、拖拽、Alt + 右键和批量保存上传原图，Pixiv 按页取 PNG 并合并预览');

  await worker.evaluate(() => { globalThis.denyOriginal = true; });
  const before = uploads.length;
  await hover(xPage);
  await dom.click(button);
  await waitUntil(async () => (await dom.details((await dom.wait(button))[0])).text.includes('重试'), '原图下载失败未显示重试');
  assert.equal(uploads.length, before);
  const downloads = await worker.evaluate(() => globalThis.downloads);
  assert(!downloads.includes(xThumb) && !downloads.includes(pixivThumb), '原图不可用时不应下载缩略图');
  await worker.evaluate(() => { globalThis.denyOriginal = false; });
  await expectOriginal(() => dom.click(button));
  console.log('PASS  原图不可用时可重试，不会静默上传缩略图');
}
