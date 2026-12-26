// 缩略图进度端到端：真实 daemon 派生任务 → 检查器底部当前资源 → 归零后自动消失。
// 用法：node tools/thumbnail-progress-test.mjs（需先构建 hawk-daemon + npm run build）
import { chromium } from 'playwright-core';
import { writeFileSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { solidPng, startTestWeb } from '../scripts/test-web-server.mjs';

// 预先编码两批不同的图片。逐张编码再落盘会让快速机器在下一张到达前完成任务，
// 无法稳定触发仅在连续积压超过 800 ms 时出现的进度卡片。
function batch(green) {
  return Array.from({ length: 64 }, (_, i) => [`photo-${i}.png`, solidPng(2400, 1800, [i * 4, green, 160])]);
}
const images = batch(80);
const retryImages = batch(100);
const server = await startTestWeb([]);
const results = [];
const check = (name, ok) => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await server.login(page);
  // SSE 连接建立后再入库，避免任务在首屏加载前完成。
  const mtime = new Date(Date.now() - 5000);
  for (const [name, png] of images) {
    const filename = path.join(server.library, name);
    writeFileSync(filename, png);
    utimesSync(filename, mtime, mtime);
  }
  await page.evaluate(async () => {
    await fetch('/api/v1/library/rescan', {
      method: 'POST',
      headers: { 'X-Hawk-Client': 'web', 'Content-Type': 'application/json' },
      body: '{}',
    });
  });
  const progress = page.locator('.thumbnail-progress');
  await progress.waitFor({ timeout: 15000 });
  check('后台任务显示在检查器内', await page.locator('.inspector .thumbnail-progress').isVisible());

  await page.waitForFunction(() => document.querySelector('.background-progress-resource')?.textContent?.includes('.png'), undefined, { timeout: 15000 });
  const resource = await page.locator('.background-progress-resource').textContent();
  check(`显示当前资源相对路径（${resource}）`, !!resource && !resource.includes(server.library));
  const bounds = await progress.boundingBox();
  check('卡片位于视口右下区域', !!bounds && bounds.x > 720 && bounds.y > 450 && bounds.x + bounds.width <= 1440 && bounds.y + bounds.height <= 900);
  check('右下角任务包含进度条', await progress.locator('.background-progress-track').isVisible());

  await progress.waitFor({ state: 'detached', timeout: 30000 });
  check('队列完成后进度卡片自动消失', (await progress.count()) === 0);
  await page.locator('.index-progress').waitFor({ state: 'detached', timeout: 2000 });
  check('缩略图积压不会留下索引进度', !(await page.locator('.index-progress').count()));
  check('主界面顶部不再显示任何后台任务条', (await page.locator('.app > .task-bar').count()) === 0);

  // 断线期间错过归零帧：重连后的 app/status 对齐必须撤掉旧卡片。
  for (const [name, png] of retryImages) {
    const filename = path.join(server.library, `retry-${name}`);
    writeFileSync(filename, png);
    utimesSync(filename, mtime, mtime);
  }
  await page.evaluate(async () => {
    await fetch('/api/v1/library/rescan', {
      method: 'POST',
      headers: { 'X-Hawk-Client': 'web', 'Content-Type': 'application/json' },
      body: '{}',
    });
  });
  await progress.waitFor({ timeout: 15000 });
  await page.context().setOffline(true);
  await page.waitForTimeout(10000);
  await page.context().setOffline(false);
  await progress.waitFor({ state: 'detached', timeout: 15000 });
  check('断线错过归零帧后重连自动清除旧卡片', (await progress.count()) === 0);
} catch (error) {
  check(error.message, false);
} finally {
  await browser?.close();
  await server.close();
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}
