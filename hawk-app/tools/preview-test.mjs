// 先构建 Web 和 daemon；FFmpeg 仅用于生成测试视频，可用 HAWK_MEDIA_TOOLS_DIR 指定。
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { videoTestTools } from '../../tools/video-smoke.mjs';
import { startTestWeb } from '../scripts/test-web-server.mjs';

const { daemonEnv, generate, nativeMedia } = videoTestTools(path.resolve(import.meta.dirname, '../resources/hawk-daemon'));
assert(nativeMedia, '视频派生预览测试仅支持 Windows 和 macOS');

const server = await startTestWeb([], [], daemonEnv);
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await server.login(page);
  const files = ['320x180', '180x320'].map((size) => {
    const file = path.join(path.dirname(server.library), size + '.mp4');
    generate('-f', 'lavfi', '-i', 'testsrc2=size=' + size + ':rate=5', '-t', '30', '-c:v', 'libx264', '-preset', 'ultrafast', file);
    return file;
  });
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.titlebar [title="导入文件"]').tap();
  await (await chooser).setFiles(files);
  await page.locator('.card .play-badge').nth(1).waitFor();
  await page
    .locator('.card .duration-badge')
    .filter({ hasText: /^0:30$/ })
    .nth(1)
    .waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.card .thumb img')].filter((img) => img.naturalWidth > 0).length === 2);
  await page.locator('.card').first().tap();
  const video = page.locator('video');
  const controls = page.locator('.video-controls');
  const pager = page.locator('.pager');
  const previous = pager.getByTitle('上一项');
  const next = pager.getByTitle('下一项');
  const playing = () => page.waitForFunction(() => document.querySelector('video')?.readyState >= 2 && !document.querySelector('video').paused);
  await playing();
  const src = await video.getAttribute('src');
  assert.ok(await previous.isDisabled());
  assert.ok(await next.isEnabled());
  assert.equal(await pager.locator('.page-index').textContent(), '1 / 2');

  const cdp = await page.context().newCDPSession(page);
  async function swipe(from, to, y) {
    const send = (type, x) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y }] });
    await send('touchStart', from);
    for (let i = 1; i <= 6; i++) await send('touchMove', from + ((to - from) * i) / 6);
    await send('touchEnd');
  }
  await swipe(330, 42, 410);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.pager')).opacity === '0');
  assert.equal(await video.getAttribute('src'), src);
  assert.ok(!(await video.evaluate((el) => el.paused)));
  await page.touchscreen.tap(185, 400);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.pager')).opacity === '1');
  await controls.getByTitle('暂停').tap();
  await page.touchscreen.tap(185, 400);
  await page.locator('.video-controls.controls-hidden').waitFor();
  await page.touchscreen.tap(185, 400);
  await page.locator('.video-controls.controls-hidden').waitFor({ state: 'detached' });
  const seek = await page.locator('.video-seek').boundingBox();
  await swipe(seek.x + 8, seek.x + seek.width * 0.7, seek.y + seek.height / 2);
  assert.ok((await video.evaluate((el) => el.currentTime)) > 15);
  assert.equal(await video.getAttribute('src'), src);
  assert.ok(await video.evaluate((el) => el.paused));
  console.log('✓ 滑动画面不换页，单击显示控件，拖动进度只调整播放位置');

  for (const [width, height] of [
    [390, 844],
    [320, 568],
    [844, 390],
    [1024, 768],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => Math.abs(document.querySelector('video').getBoundingClientRect().x) < 1);
    assert.deepEqual(await video.boundingBox(), { x: 0, y: 0, width, height });
    assert.ok(await controls.evaluate((el) => el.scrollWidth <= el.clientWidth));
    const nav = await pager.boundingBox();
    const bar = await controls.boundingBox();
    assert.ok(nav.y + nav.height < bar.y && bar.y + bar.height <= height);
  }
  console.log('✓ 横竖屏视频占满视口，导航和播放条独立悬浮');

  await controls.getByTitle('全屏', { exact: true }).tap();
  await page.waitForFunction(() => document.fullscreenElement?.classList.contains('overlay'));
  await next.tap();
  await playing();
  assert.notEqual(await video.getAttribute('src'), src);
  assert.ok(await next.isDisabled());
  assert.ok(await page.evaluate(() => !!document.fullscreenElement));
  await controls.getByTitle('退出全屏').tap();
  await previous.tap();
  await playing();
  assert.equal(await video.getAttribute('src'), src);
  await page.locator('.overlay .close').tap();
  await video.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log('✓ 全屏切换与上一项、下一项，首尾禁用，关闭释放播放器');
} finally {
  await browser?.close();
  await server.close();
}
