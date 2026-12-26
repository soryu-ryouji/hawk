// npm run build 后执行 node tools/grid-test.mjs。使用临时库与真实 Web 登录，不连接桌面端。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startTestWeb } from '../scripts/test-web-server.mjs';

const server = await startTestWeb(
  Array.from({ length: 120 }, (_, i) => ['素材-' + i + '.png', 240, 240, [70 + i, 90 + ((i * 30) % 100), 110]]),
  ['春日画册'],
);
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 880 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await server.login(page);
  const cards = page.locator('.card');
  const selected = page.locator('.card.selected');
  const grid = page.locator('.grid-scroll');
  await cards.nth(5).waitFor();
  const filters = page.locator('.filterbar');
  await page.keyboard.press('Control+Shift+f');
  await filters.waitFor();
  await page.reload();
  await filters.waitFor();
  await cards.nth(5).waitFor();
  await page.getByTitle('评分筛选', { exact: true }).click();
  assert.equal(await page.getByRole('menuitemradio', { name: '未评分' }).locator('.amount').innerText(), '120');
  await page.getByRole('menuitemradio', { name: '未评分' }).click();
  await cards.nth(5).waitFor();
  await page.getByTitle('格式筛选', { exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'PNG' }).click();
  await cards.nth(5).waitFor();
  await cards.first().click();
  const filter = page.locator('.filter-btn');
  await filter.click();
  assert.equal(await filter.getAttribute('aria-expanded'), 'false');
  assert.equal(await filter.locator('.filter-count').innerText(), '2');
  assert.equal(await selected.count(), 1);
  await filter.click();
  await page.getByTitle('评分筛选', { exact: true }).click();
  await page.getByRole('menuitemradio', { name: '未评分' }).click();
  assert.equal(await selected.count(), 1);
  await page.getByTitle('格式筛选', { exact: true }).click({ button: 'right' });
  await cards.nth(5).waitFor();
  assert.equal(await filter.locator('.filter-count').innerText(), '1');
  await page.getByTitle('颜色筛选', { exact: true }).click();
  await page.getByLabel('十六进制颜色').fill('FFFFFF');
  await page.getByTitle('应用颜色').click();
  await page.locator('.chip').filter({ hasText: '#FFFFFF' }).waitFor();
  await page.keyboard.press('Control+Alt+Shift+f');
  await cards.nth(5).waitFor();
  assert.equal(await filter.locator('.filter-count').count(), 0);
  await filter.click();
  console.log('✓ 收展记忆、交叉筛选、保留选区、单项右键清除和快捷键重置');
  await cards.nth(1).click();
  await cards.nth(4).click({ modifiers: ['Shift'] });
  await cards.nth(2).click({ modifiers: ['Shift'] });
  assert.equal(await selected.count(), 2);
  const { x, y } = await grid.boundingBox();
  await page.mouse.click(x + 7, y + 20);
  assert.equal(await selected.count(), 0);
  await page.mouse.move(x + 7, y + 6);
  await page.mouse.down();
  await page.mouse.move(x + 240, y + 80, { steps: 6 });
  await page.mouse.up();
  assert.equal(await selected.count(), 2);
  await page.keyboard.press('Escape');
  assert.equal(await selected.count(), 0);
  console.log('✓ Shift 收缩选区、跨卡片框选、空白点击和 Esc 清空');

  // 强制停在只借到网格小图的首帧，Chromium 会给无 src 的 img 画出白框。
  const previewFiles = /\/item\/(file\?|thumbnail\?.*size=1024)/;
  await cards.first().locator('img').waitFor();
  const gate = Promise.withResolvers();
  await page.route(previewFiles, async (route) => {
    await gate.promise;
    await route.continue();
  });
  await cards.first().dblclick();
  try {
    await page.locator('.overlay .track-original').waitFor();
    assert.equal(await page.locator('.overlay img:not([src])').count(), 0);
    assert.ok(
      await page
        .locator('.track-img')
        .nth(1)
        .evaluate((el) => el.style.backgroundImage.includes('blob:')),
    );
  } finally {
    gate.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
  const image = await page.locator('img.track-original').elementHandle();
  assert.deepEqual(await image.boundingBox(), { x: 0, y: 0, width: 1440, height: 880 });
  assert.deepEqual(await page.locator('.gesture').boundingBox(), await image.boundingBox());
  await page.mouse.move(720, 440);
  await page.mouse.wheel(0, -120);
  await page.locator('.pager .reset').waitFor();
  assert.ok(await image.evaluate((img) => img.isConnected && img.getBoundingClientRect().width > img.offsetWidth));
  await page.mouse.click(720, 440, { button: 'right' });
  await page.locator('.menu').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.menu').count(), 0);
  assert.equal(await page.locator('.overlay').count(), 1);
  await page.keyboard.press('ArrowRight');
  await page.locator('.page-index').filter({ hasText: '2 / 120' }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.overlay').count(), 0);
  console.log('✓ 缩放复用原图、菜单与预览分层关闭、键盘切图');

  const handle = page.locator('.col-resize-handle').first();
  const divider = await handle.boundingBox();
  await page.mouse.move(divider.x + 2, 240);
  await page.mouse.down();
  await page.mouse.move(divider.x + 182, 240, { steps: 12 });
  await page.mouse.up();
  const width = async () => (await page.locator('.sidebar').boundingBox()).width;
  assert.equal(await width(), 400);
  await page.setViewportSize({ width: 960, height: 760 });
  await page.waitForFunction(() => document.querySelector('.grid-scroll').clientWidth >= 490 && document.querySelector('.sidebar').offsetWidth <= 220);
  assert.ok((await page.locator('.inspector').boundingBox()).width >= 240);
  await page.setViewportSize({ width: 1440, height: 880 });
  await page.waitForFunction(() => document.querySelector('.sidebar').offsetWidth === 400);
  await handle.dblclick();
  assert.equal(await width(), 220);
  await page.locator('.titlebar [title="隐藏检查器"]').click();
  await page.locator('.titlebar input[type=range]').focus();
  await page.keyboard.press('ArrowRight');
  await page.reload();
  await cards.first().waitFor();
  await page.locator('.titlebar [title="显示检查器"]').waitFor();
  assert.equal(await page.locator('.titlebar input[type=range]').inputValue(), '168');
  await page.locator('.titlebar [title="显示检查器"]').click();
  await page.locator('.inspector').waitFor();
  console.log('✓ 拖拽和双击栏宽、窄窗保护、缩略图与检查器偏好恢复');

  const layout = page.locator('.layout-toggle');
  await layout.click();
  await grid.hover();
  await page.keyboard.down('Alt');
  await page.mouse.wheel(0, 120);
  await page.keyboard.up('Alt');
  await page.waitForFunction(() => document.querySelector('.titlebar input[type=range]').value === '160');
  await page.reload();
  await cards.first().waitFor();
  assert.equal(await layout.getAttribute('aria-pressed'), 'true');
  await layout.click();
  assert.equal(await layout.getAttribute('aria-pressed'), 'false');
  console.log('✓ 等大网格切换、布局记忆与 Alt + 滚轮缩放');

  // 阻塞详情请求。骨架到达后，文件名、选择、缩略图和预览都应可用。
  const detailPath = '**/api/v1/item/list';
  let releaseDetails;
  const blocked = new Promise((resolve) => {
    releaseDetails = resolve;
  });
  await page.route(detailPath, async (route) => {
    await blocked;
    await route.continue();
  });
  const pending = page.waitForRequest(detailPath);
  await page.reload();
  await pending;
  await page.waitForFunction(() => document.querySelector('.card .thumb img')?.naturalWidth > 0);
  const thumb = await cards.first().locator('.thumb img').elementHandle();
  const thumbnailUrl = await thumb.getAttribute('src');
  assert.match(await cards.first().locator('.name').innerText(), /^素材-\d+\.png$/);
  assert.equal(await grid.getAttribute('aria-busy'), 'true');
  await cards.first().dblclick();
  await page.waitForFunction(() => document.querySelector('.track-original')?.naturalWidth > 0);
  await page.keyboard.press('Escape');
  assert.equal(await selected.count(), 1);
  releaseDetails();
  await page.waitForFunction(() => document.querySelector('.grid-scroll')?.getAttribute('aria-busy') === 'false');
  await page.unroute(detailPath);
  assert.ok(await thumb.evaluate((img, url) => img.isConnected && img.src === url, thumbnailUrl));
  console.log('✓ 详情挂起时先显示缩略图并支持选择和预览，详情返回复用缩略图节点');

  // ---- 虚拟行预热上下 200px，已显示的图留到卡片卸载 ----
  const prewarm = await page
    .waitForFunction(
      () => {
        const rootEl = document.querySelector('.grid-scroll');
        if (!rootEl) return false;
        const root = rootEl.getBoundingClientRect();
        const metrics = [...document.querySelectorAll('.card')].map((card) => {
          const rect = card.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, loaded: !!card.querySelector('img')?.getAttribute('src') };
        });
        const near = metrics.filter((m) => m.top >= root.bottom - 1 && m.top <= root.bottom + 200);
        const far = metrics.filter((m) => m.top > root.bottom + 200);
        return near.length > 0 && near.every((m) => m.loaded) && far.length > 0 && far.every((m) => !m.loaded);
      },
      null,
      { timeout: 20_000 },
    )
    .catch(() => null);
  assert.ok(prewarm, '滚动容器 200px 预热区内应加载缩略图，更远的 overscan 卡片不应加载');

  await page.keyboard.press('Escape');
  assert.equal(await selected.count(), 0);
  const firstId = (await cards.first().getAttribute('data-item-id')).split('\n')[0];
  const gridWidth = await grid.evaluate((el) => el.clientWidth);
  const waitForOpacity = (opacity) =>
    page.waitForFunction(
      (value) => getComputedStyle(document.querySelector('.grid-scroll')).getPropertyValue('--scrollbar-opacity') === value,
      String(opacity),
    );
  await waitForOpacity(0);
  await grid.evaluate((el) => {
    el.scrollTop = 700;
  });
  await waitForOpacity(1);
  assert.equal(await page.locator('.sidebar-body').evaluate((el) => getComputedStyle(el).getPropertyValue('--scrollbar-opacity')), '0');
  assert.equal(await grid.evaluate((el) => el.clientWidth), gridWidth);
  await page.waitForFunction(() => {
    const root = document.querySelector('.grid-scroll').getBoundingClientRect();
    const visible = [...document.querySelectorAll('.card')].filter((card) => {
      const rect = card.getBoundingClientRect();
      return rect.bottom > root.top && rect.top < root.bottom;
    });
    return visible.length && visible.every((card) => card.querySelector('.thumb img')?.naturalWidth);
  });
  const retained = () => thumb.evaluate((img, url) => img.isConnected && img.getAttribute('src') === url && img.naturalWidth > 0, thumbnailUrl);
  assert.ok(await thumb.evaluate((img) => img.getBoundingClientRect().bottom < document.querySelector('.grid-scroll').getBoundingClientRect().top - 200));
  assert.ok(await retained(), '原卡片仍在虚拟行内，应保留已显示的缩略图');
  await grid.evaluate((el) => {
    el.scrollTop = 0;
  });
  await waitForOpacity(0);
  assert.equal(await grid.evaluate((el) => el.clientWidth), gridWidth);
  console.log('✓ 滚动时滑块出现，停下后隐藏，内容宽度保持不变');
  assert.ok(await retained(), '短距离回滚不应重建图片');
  console.log('✓ 缩略图按滚动容器 200px 预热，短距离回滚复用原图节点和地址');

  // 第一次搜索停在列表请求，第二次停在详情请求。第三次搜索应能直接完成。
  const search = page.locator('.titlebar .search-box input');
  const submit = async (text) => {
    await search.fill(text);
    await search.press('Enter');
  };
  const hold = Promise.withResolvers();
  const delayedSearch = async (text, path) => {
    await page.route(
      path,
      async (route) => {
        await hold.promise;
        await route.continue();
      },
      { times: 1 },
    );
    const request = page.waitForRequest(path);
    await submit(text);
    return request;
  };
  try {
    const first = await delayedSearch('素材-51', '**/api/v1/item/skeleton');
    const second = await delayedSearch('素材-52', detailPath);
    await submit('素材-53');
    await cards.filter({ hasText: '素材-53.png' }).waitFor();
    hold.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    for (const req of [first, second]) {
      assert.equal(await req.response(), null);
      assert.equal(req.failure()?.errorText, 'net::ERR_ABORTED');
    }
    assert.equal(await cards.count(), 1);
    assert.match(await cards.first().innerText(), /素材-53\.png/);
  } finally {
    hold.resolve();
  }
  await submit('');
  await cards.nth(5).waitFor();
  console.log('✓ 快速搜索取消旧列表和详情请求，只保留最后一次结果');

  const position = 2200;
  await grid.evaluate((el, top) => (el.scrollTop = top), position);
  await page.waitForFunction(() => {
    const grid = document.querySelector('.grid-scroll');
    const last = grid.querySelector('.row:last-child');
    return grid.getAttribute('aria-busy') === 'false' && last?.getBoundingClientRect().bottom > grid.getBoundingClientRect().bottom;
  });
  const visibleKey = () =>
    grid.evaluate(
      (el) => [...el.querySelectorAll('.card')].find((card) => card.getBoundingClientRect().bottom > el.getBoundingClientRect().top)?.dataset.itemId,
    );
  const anchor = await visibleKey();
  assert.ok(anchor);
  await page.keyboard.press('Control+f');
  await page.keyboard.insertText('春日');
  await page.locator('.search-box [role=option]').nth(1).waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.locator('.crumb.current').filter({ hasText: '春日画册' }).waitFor();
  assert.equal(await page.locator('.titlebar .search-box input').inputValue(), '');
  assert.deepEqual(errors, []);
  console.log('✓ 搜索建议跳转文件夹且不残留关键词');

  await page.locator('.grid-scroll .empty').waitFor();
  const restoredWindow = page.waitForRequest(detailPath);
  await page.getByTitle('后退', { exact: true }).click();
  const { ids } = (await restoredWindow).postDataJSON();
  assert.ok(ids.includes(anchor.split('\n')[0]) && !ids.includes(firstId), '后退应直接读取原视口，跳过首页详情');
  await page.waitForFunction((y) => document.querySelector('.grid-scroll')?.scrollTop === y, position);
  assert.equal(await visibleKey(), anchor);
  assert.equal(await selected.count(), 0);
  assert.deepEqual(errors, []);
  console.log('✓ 后退恢复浏览位置，只读取目标视口详情');

  const beforeLock = await grid.elementHandle();
  await server.setLock('folder', '春日画册', 'pw');
  await page.waitForFunction((node) => !node.isConnected, beforeLock);
  await cards.nth(5).waitFor();
  assert.equal(await grid.evaluate((el) => el.scrollTop), 0);
  assert.deepEqual(errors, []);
  console.log('✓ 文件夹上锁后清除旧的浏览位置');

  const copies = await startTestWeb(
    [
      ['original.png', 96, 64, [10, 40, 80]],
      ['album/sub.copy.PNG', 96, 64, [10, 40, 80]],
    ],
    ['album'],
  );
  const editor = await browser.newPage({ viewport: { width: 1440, height: 880 } });
  try {
    await copies.login(editor);
    const original = path.join(copies.library, 'original.png');
    const before = readFileSync(original);
    const target = 'album/sub.copy.PNG';
    const copy = editor.locator('.card').filter({ hasText: 'sub.copy.PNG' });
    await copy.click({ button: 'right' });
    await editor.getByText('编辑图片…', { exact: true }).click();
    await editor.locator('[title="顺时针旋转 90°"]').click();
    const saved = editor.waitForResponse('**/api/v1/item/replace');
    await editor.locator('.save-btn').click();
    assert.equal((await (await saved).json()).data.path, target);
    assert.deepEqual(readFileSync(original), before);
    const edited = readFileSync(path.join(copies.library, target));
    // PNG 的 IHDR 宽高，验证磁盘与界面均更新，且只修改目标路径。
    assert.deepEqual([edited.readUInt32BE(16), edited.readUInt32BE(20)], [64, 96]);
    await copy.filter({ hasText: '64 × 96' }).waitFor({ timeout: 5000 });
    console.log('✓ 旋转只写入指定副本，尺寸生成后自动刷新网格');
  } finally {
    await editor.close();
    await copies.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
