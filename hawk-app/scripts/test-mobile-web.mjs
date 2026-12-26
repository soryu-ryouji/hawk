// npm run test:mobile 使用真实 Web 监听器和 Chrome 触屏视口。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { solidPng, startTestWeb } from './test-web-server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'build'], { cwd: root, stdio: 'inherit' });
const server = await startTestWeb([
  ['panorama.png', 1200, 400, [79, 140, 255]],
  ['portrait.png', 400, 1200, [229, 83, 75]],
  ['square.png', 800, 800, [120, 200, 120]],
  ['wide.png', 1600, 500, [200, 160, 60]],
]);
let browser;
let page;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const loggedIn = page.waitForResponse((r) => r.url().endsWith('/app/session') && r.request().method() === 'POST');
  await server.login(page);
  assert.equal((await loggedIn).status(), 200);
  assert.ok((await page.context().cookies()).some((c) => c.name === 'hawk_session' && c.httpOnly && c.sameSite === 'Strict'));
  assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(server.accessKey));
  await page.reload();
  await page.locator('.app').waitFor();
  console.log('✓ 登录后使用 HttpOnly Cookie，刷新后复用会话');

  const waitForCards = (count) => page.waitForFunction((n) => document.querySelectorAll('.card').length === n, count);
  await waitForCards(4);
  assert.ok(await page.locator('body.mobile.touch').isVisible());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  assert.ok(!(await page.locator('.titlebar .search-box').isVisible()));
  await page.locator('.titlebar .sort-btn').tap();
  assert.match(await page.locator('.mask .menu').innerText(), /修改时间/);
  await page.locator('.mask .menu .item.checked').tap();
  await page.locator('.mask .menu').waitFor({ state: 'hidden' });
  const filter = page.locator('.titlebar .filter-btn');
  await filter.tap();
  await page.locator('.filterbar').waitFor();
  await page.getByTitle('评分筛选', { exact: true }).tap();
  await page.getByRole('menuitemradio', { name: '未评分' }).tap();
  await waitForCards(4);
  await filter.tap();
  assert.equal(await filter.getAttribute('aria-expanded'), 'false');
  assert.equal(await filter.locator('.filter-count').innerText(), '1');
  await filter.tap();
  await page.getByTitle('格式筛选', { exact: true }).tap();
  await page.getByRole('menuitemradio', { name: 'PNG' }).tap();
  await waitForCards(4);
  assert.equal(await filter.locator('.filter-count').innerText(), '2');
  assert.ok(await page.locator('.filterbar').evaluate((el) => el.scrollWidth <= el.clientWidth));
  await page.getByTitle('尺寸筛选', { exact: true }).tap();
  await page.getByText('720p', { exact: true }).tap();
  await waitForCards(1);
  const panel = await page.locator('.filter-panel.open').boundingBox();
  assert.ok(panel.x >= 0 && panel.x + panel.width <= 390);
  await page.keyboard.press('Escape');
  await page.locator('.filter-panel.open').waitFor({ state: 'hidden' });
  await page.getByTitle('清除全部筛选').tap();
  await waitForCards(4);
  await filter.tap();
  await page.locator('.titlebar .mobile-search-btn').tap();
  const search = page.locator('.mobile-search-mask input');
  await search.waitFor();
  assert.ok(await search.evaluate((el) => document.activeElement === el));
  await page.locator('.mobile-search-mask').tap({ position: { x: 2, y: 800 } });
  await search.waitFor({ state: 'hidden' });
  console.log('✓ 窄屏布局、排序、筛选和搜索');

  await page.locator('.card').first().tap();
  await page.waitForFunction(() => {
    const img = document.querySelector('.overlay .track-original');
    if (!img?.naturalWidth) return false;
    const box = img.getBoundingClientRect();
    return box.left >= -1 && box.right <= innerWidth + 1;
  });
  await page.keyboard.press('Escape');
  await page.locator('.overlay').waitFor({ state: 'hidden' });
  console.log('✓ 触屏点按打开原图，预览在视口内');

  // 通过实际文件选择器上传，检查 SSE 让网格同步更新。
  const uploaded = page.waitForResponse((r) => r.url().endsWith('/item/upload'));
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.titlebar [title="导入文件"]').tap();
  await (
    await chooser
  ).setFiles({
    name: 'smoke.png',
    mimeType: 'image/png',
    buffer: solidPng(48, 48, [10, 30, 80]),
  });
  const response = await uploaded;
  assert.equal(response.status(), 200);
  const { data } = await response.json();
  await waitForCards(5);
  const deleted = await page.evaluate(async (id) => {
    const res = await fetch('/api/v1/item/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hawk-Client': 'web' },
      body: JSON.stringify({ id }),
    });
    return res.status;
  }, data.item.id);
  assert.equal(deleted, 200);
  await waitForCards(4);
  console.log('✓ 二进制上传、删除和 SSE 更新');

  await page.locator('.titlebar [title="设置"]').tap();
  await page.getByRole('button', { name: '连接', exact: true }).tap();
  const loggedOut = page.waitForResponse((r) => r.url().endsWith('/app/session') && r.request().method() === 'DELETE');
  await page.getByRole('button', { name: '退出登录' }).tap();
  assert.equal((await loggedOut).status(), 200);
  await page.locator('.connect-card input').waitFor();
  assert.ok(!(await page.context().cookies()).some((c) => c.name === 'hawk_session'));
  assert.deepEqual(errors, []);
  console.log('✓ 退出后撤销会话并返回登录页');
} catch (error) {
  const screenshot = path.join(root, '.tmp', 'mobile-failure.png');
  await page?.screenshot({ path: screenshot }).catch(() => {});
  console.error('移动端测试截图', screenshot);
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
