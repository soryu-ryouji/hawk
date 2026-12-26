// 临时库和真实 Web 登录。验证移动目标、锁内子目录、快捷键和重新锁定。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { solidPng, startTestWeb } from '../scripts/test-web-server.mjs';

const server = await startTestWeb(
  [
    ['海报.png', 240, 180, [77, 106, 141]],
    ['插图.png', 180, 240, [173, 131, 107]],
    ['作品/原稿/收藏.png', 220, 220, [107, 141, 123]],
  ],
  ['作品', '作品/原稿', '作品集', '设计', '设计/封面', ...Array.from({ length: 60 }, (_, i) => '项目' + i)],
);
let browser;
try {
  await server.setLock('folder', '作品', 'pw');
  await server.setLock('tag', '未发布', 'pw');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 800 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await server.login(page);
  const folder = (name) => page.locator('.folder-tree .node[title="' + name + '"]');
  const pin = async (name) => {
    await folder(name).click({ button: 'right' });
    await page.getByText('固定到快速访问', { exact: true }).click();
    await page.locator('.quick-access .node[title="' + name + '"]').waitFor();
  };
  await folder('设计').locator('.arrow').waitFor();
  assert.equal(await folder('设计').getAttribute('aria-expanded'), 'false');
  await folder('设计').locator('.arrow').click();
  await pin('设计/封面');
  await folder('设计/封面').click();
  await folder('设计').press('ArrowLeft');
  await page.reload();
  await folder('设计').locator('.arrow').waitFor();
  assert.equal(await folder('设计').getAttribute('aria-expanded'), 'false');
  await folder('设计').press('ArrowRight');
  await page.locator('.folder-tree .node.active[title="设计/封面"]').waitFor();
  await page.locator('.sidebar .entry').first().click();
  console.log('PASS  刷新后恢复深层目录且保留父目录的手动折叠');
  const cards = page.locator('.card');
  await cards.nth(1).waitFor();
  assert.equal(await cards.count(), 2);
  await cards.filter({ hasText: '海报' }).click();
  const rating = page.waitForResponse((r) => r.url().endsWith('/item/batch_update') && r.request().postDataJSON()?.star === 4);
  await page.keyboard.press('4');
  assert.ok((await rating).ok());
  await page.keyboard.press('m');
  const dialog = page.locator('.move-dialog');
  const search = dialog.locator('input');
  await search.waitFor();
  assert.ok(await search.evaluate((el) => el === document.activeElement));
  assert.match(await dialog.getByRole('option').first().innerText(), /封面/);
  assert.ok(await dialog.getByText('移动', { exact: true }).isDisabled());
  await search.fill('原稿');
  await dialog.getByText('没有匹配的文件夹').waitFor();
  await search.press('Enter');
  assert.ok(await dialog.isVisible());
  await search.fill('项目');
  for (let i = 0; i < 18; i++) await search.press('ArrowDown');
  await dialog.locator('[role="option"][aria-selected="true"][aria-posinset="19"]').waitFor();
  await search.fill('设计 封面');
  await search.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  await folder('设计/封面').locator('.count').filter({ hasText: '1' }).waitFor();
  assert.ok(existsSync(path.join(server.library, '设计/封面/海报.png')));
  console.log('PASS  固定目录、数字评分、路径搜索与键盘移动');

  await cards.filter({ hasText: '插图' }).click();
  await page.keyboard.press('m');
  await dialog.getByText('已上锁', { exact: true }).click();
  await dialog.getByRole('option', { selected: true, name: '作品' }).waitFor();
  await dialog.getByRole('img', { name: '已锁定' }).waitFor();
  await dialog.getByText('移动', { exact: true }).click();
  await cards.filter({ hasText: '插图' }).waitFor({ state: 'hidden' });
  assert.ok(existsSync(path.join(server.library, '作品/插图.png')));
  await folder('作品').click();
  const password = page.locator('.lock-screen input');
  await password.fill('wrong');
  await password.press('Enter');
  await page.locator('.lock-screen [role="alert"]').waitFor();
  await password.fill('pw');
  await password.press('Enter');
  await page.locator('.relock').waitFor();
  await folder('作品').locator('.arrow').waitFor();
  assert.equal(await folder('作品').getAttribute('aria-expanded'), 'false');
  assert.equal(await folder('作品/原稿').count(), 0);
  await folder('设计/封面').waitFor();
  await folder('作品').locator('.arrow').click();
  await pin('作品/原稿');
  await folder('作品/原稿').click();
  await cards.filter({ hasText: '收藏' }).click();
  await page.keyboard.press('Space');
  await page.locator('.overlay').waitFor();
  await page.keyboard.press('Control+Shift+l');
  await password.waitFor();
  assert.equal(await page.locator('.quick-access .node[title="作品/原稿"]').count(), 0);
  assert.equal(await page.locator('.relock').count(), 0);
  assert.doesNotMatch(await page.locator('body').innerText(), /原稿|收藏\.png/);
  assert.equal(await cards.count(), 0);
  await page.locator('.sidebar .entry').first().click();
  await page.getByRole('button', { name: '解锁全部内容' }).click();
  const globalPassword = page.getByRole('dialog').locator('input');
  await globalPassword.fill('pw');
  await globalPassword.press('Enter');
  await page.locator('.quick-access .node[title="作品/原稿"]').waitFor();
  await folder('作品/原稿').waitFor();
  await folder('作品').press('ArrowLeft');
  await page.locator('.quick-access .node[title="作品/原稿"]').click();
  await cards.filter({ hasText: '收藏' }).waitFor();
  assert.equal(await folder('作品').getAttribute('aria-expanded'), 'false');
  await folder('作品').click();
  await page.setViewportSize({ width: 390, height: 740 });
  await page.locator('.relock').click();
  await password.waitFor();
  assert.equal(await page.evaluate(() => document.body.scrollWidth > innerWidth), false);
  console.log('PASS  解锁不展开、恢复手动展开、快速访问不展开、预览快捷锁定与窄屏锁定');

  // 另一个窗口给当前预览的素材批量添加锁定标签，旁观窗口必须退出预览并撤回卡片。
  const observer = await browser.newPage();
  observer.setDefaultTimeout(6000);
  observer.on('pageerror', (e) => errors.push(e.message));
  await server.login(observer);
  await observer.locator('.card').filter({ hasText: '海报' }).dblclick();
  await observer.locator('.overlay').waitFor();
  const updated = await page.evaluate(async () => {
    async function post(route, body) {
      const res = await fetch('/api/v1/item/' + route, {
        method: 'POST',
        headers: { 'X-Hawk-Client': 'web', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(route + ' HTTP ' + res.status);
      return (await res.json()).data;
    }
    const { items } = await post('skeleton', {});
    return (await post('batch_update', { ids: items.map((item) => item.id), add_tags: ['未发布'] })).updated;
  });
  assert.equal(updated, 1);
  await observer.locator('.overlay').waitFor({ state: 'hidden' });
  await observer.locator('.card').waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
  console.log('PASS  批量添加已上锁标签后，另一窗口关闭预览并刷新网格');

  await observer.locator('.folder-tree .node[title="设计"]').click();
  await observer.locator('.folder-tree .node[title="设计"]').press('ArrowRight');
  const source = path.join(path.dirname(server.library), '参考');
  mkdirSync(path.join(source, '海边'), { recursive: true });
  writeFileSync(path.join(source, '海边', '图.png'), solidPng(50, 60, [41, 55, 63]));
  writeFileSync(path.join(source, '.隐藏.png'), solidPng(50, 60, [0, 12, 74]));
  const chooseFolder = observer.waitForEvent('filechooser');
  await observer.getByRole('button', { name: '导入文件夹', exact: true }).click();
  await (await chooseFolder).setFiles(source);
  await observer.locator('.folder-tree .node[title="设计/参考"]').press('ArrowRight');
  await observer.locator('.folder-tree .node[title="设计/参考/海边"]').waitFor();
  assert.ok(existsSync(path.join(server.library, '设计/参考/海边/图.png')));
  assert.ok(!existsSync(path.join(server.library, '设计/参考/.隐藏.png')));
  assert.deepEqual(errors, []);
  console.log('PASS  空文件夹导入保留目录结构并跳过隐藏项');
} finally {
  await browser?.close();
  await server.close();
}
