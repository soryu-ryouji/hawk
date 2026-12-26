// 拖拽功能端到端复现：真实浏览器（系统 Chrome）+ 真实鼠标事件。
// 场景：多选拖到侧栏文件夹，检查高亮和移动；锁定该文件夹后再拖入，核对磁盘位置与网格可见性。
// 用法：node tools/dnd-test.mjs（需先构建 hawk-daemon + npm run build；临时库与进程自动清理）
import { chromium } from 'playwright-core';
import { startTestWeb } from '../scripts/test-web-server.mjs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = await startTestWeb([
  ['red.png', 4, 4, [255,0,0]],
  ['green.png', 4, 4, [0,255,0]],
  ['blue.png', 4, 4, [0,0,255]],
], ['sub']);

const results = [];
const check = (name, ok) => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

let browser;
let page;
const consoleErrors = [];
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (m.location().url.endsWith('/api/v1/app/startup') && m.text().includes('401')) return;
    consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  // 拖拽事件探针：记录捕获阶段全部 drag 事件与 dataTransfer 状态 + 侧栏 DOM 变动
  await page.addInitScript(() => {
    window.__dragLog = [];
    window.__mutations = [];
    const startObserver = () => {
      new MutationObserver((records) => {
        for (const r of records) {
          if (r.type === 'childList' && (r.addedNodes.length || r.removedNodes.length)) {
            window.__mutations.push({
              t: Math.round(performance.now()),
              target: String(r.target.className ?? '').slice(0, 40),
              added: r.addedNodes.length,
              removed: r.removedNodes.length,
            });
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    };
    if (document.body) startObserver();
    else document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    // dragover/drop 用冒泡阶段探测：document 冒泡晚于行内 Vue 处理器，能真实反映 defaultPrevented
    for (const t of ['dragstart', 'dragend', 'dragenter', 'dragleave']) {
      document.addEventListener(
        t,
        (e) => {
          const dt = e.dataTransfer;
          window.__dragLog.push({
            t: Math.round(performance.now()),
            type: t,
            target: String(e.target.className ?? '').slice(0, 50),
            types: dt ? [...dt.types] : null,
            defaultPrevented: e.defaultPrevented,
          });
        },
        true,
      );
    }
    for (const t of ['dragover', 'drop']) {
      document.addEventListener(t, (e) => {
        const dt = e.dataTransfer;
        window.__dragLog.push({
          t: Math.round(performance.now()),
          type: t,
          target: String(e.target.className ?? '').slice(0, 50),
          types: dt ? [...dt.types] : null,
          data: t === 'drop' && dt ? dt.getData('application/x-hawk-items') : undefined,
          defaultPrevented: e.defaultPrevented,
          at: String(document.elementFromPoint(e.clientX, e.clientY)?.className ?? '?').slice(0, 50),
        });
      });
    }
  });
  page.on('response', async (r) => {
    if (r.status() >= 400 && !r.url().endsWith('/api/v1/app/startup')) {
      console.log('HTTP', r.status(), r.url(), await r.text().catch(() => ''));
    }
  });

  await server.login(page);
  const listFolder = () => page.evaluate(async () => {
    const res = await fetch('/api/v1/item/list', {
      method: 'POST',
      headers: { 'X-Hawk-Client': 'web', 'Content-Type': 'application/json' },
      body: JSON.stringify({ folders: ['sub'] }),
    });
    return res.json();
  });
  await page.waitForSelector('.card', { timeout: 15000 });
  await page.waitForTimeout(800);

  const cards = page.locator('.card');
  const count = await cards.count();
  check(`网格渲染 ${count} 张卡片`, count === 3);

  // 多选：点第 1 张，Ctrl+点第 2 张
  await cards.nth(0).click();
  await cards.nth(1).click({ modifiers: ['Control'] });
  await page.waitForTimeout(200);
  const selectedCount = await page.locator('.card.selected').count();
  check(`Ctrl 多选后选中 ${selectedCount} 张`, selectedCount === 2);

  // 拖第 1 张（已选中）到侧栏文件夹树 sub 行
  const sidebarFolder = page.locator('.sidebar .node', { hasText: 'sub' }).first();
  check('侧栏存在 sub 文件夹行', (await sidebarFolder.count()) === 1);

  const srcBox = await cards.nth(0).boundingBox();
  const dstBox = await sidebarFolder.boundingBox();
  check('卡片与目标都可定位', !!srcBox && !!dstBox);

  // 方式一：Playwright 专用 dragTo（CDP 级 HTML5 DnD，与真实浏览器行为一致）
  await cards.nth(0).dragTo(sidebarFolder, { force: true });
  await page.waitForTimeout(1500);
  const listAfterDragTo = await listFolder();
  check(`dragTo 方式：sub 内 item 数 = ${listAfterDragTo.data.total}（期望 2）`, listAfterDragTo.data.total === 2);

  // 方式二：原始 mouse.down/move/up（对照：此方式在对照页可触发 drop）
  await page.evaluate(() => { window.__dragLog = []; window.__mutations = []; });
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await page.mouse.down();
  await page.evaluate(() => {
    document.addEventListener('dragstart', (e) => { window.__srcNode = e.target; }, { once: true, capture: true });
  });
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(
      srcBox.x + ((dstBox.x + dstBox.width / 2 - srcBox.x) * i) / 10,
      srcBox.y + ((dstBox.y + dstBox.height / 2 - srcBox.y) * i) / 10,
    );
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(300);

  // drop 前：指针命中元素的完整信息 + 侧栏结构快照
  const probe = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    const path = [];
    let cur = el;
    while (cur && path.length < 6) {
      path.push(cur.tagName + '.' + String(cur.className).split(' ').join('.'));
      cur = cur.parentElement;
    }
    const nodes = [...document.querySelectorAll('.sidebar .node')].map((n) => ({
      text: n.textContent?.slice(0, 20),
      rect: n.getBoundingClientRect().toJSON(),
    }));
    return { path, nodes };
  }, [dstBox.x + dstBox.width / 2, dstBox.y + dstBox.height / 2]);
  console.log('指针命中路径:', probe.path.join(' < '));
  console.log('侧栏文件夹行:', JSON.stringify(probe.nodes));

  // 拖拽悬停中：行应出现高亮（证明 dragover 通过 MIME 检查）
  const highlighted = await sidebarFolder.evaluate((el) => el.classList.contains('drop-target'));
  check('悬停时文件夹行高亮（dragover MIME 检查通过）', highlighted);

  await page.mouse.up();
  await page.waitForTimeout(200);
  const dragLog = await page.evaluate(() => window.__dragLog);
  const dragStart = dragLog.find((e) => e.type === 'dragstart')?.t ?? 0;
  const dragEnd = dragLog.find((e) => e.type === 'dragend')?.t ?? Infinity;
  console.log('--- drag 事件流 ---');
  for (const ev of dragLog.filter((e) => e.type !== 'dragover')) {
    console.log(JSON.stringify(ev));
  }
  const overs = dragLog.filter((e) => e.type === 'dragover');
  console.log(`dragover ${overs.length} 次, 最后:`, JSON.stringify(overs.at(-1)));
  const mutations = await page.evaluate(() => window.__mutations);
  const inDrag = mutations;
  console.log(`拖拽窗口内 DOM 变动 ${inDrag.length} 处:`);
  for (const m of inDrag.slice(0, 12)) console.log(JSON.stringify(m));
  const srcHealth = await page.evaluate(() => ({
    connected: window.__srcNode?.isConnected ?? 'no-dragstart',
    sameNode: window.__srcNode ? window.__srcNode === document.querySelector('.card.selected') : 'n/a',
  }));
  console.log('拖拽源节点状态:', JSON.stringify(srcHealth));
  const toast = await page.locator('.toast').textContent({ timeout: 1000 }).catch(() => null);
  console.log('方式二 drop 后 toast:', toast ?? '(无)');
  await page.waitForTimeout(1500);

  // 断言移动结果：两张图进入 sub（通过 API 查文件夹过滤）
  const list = await listFolder();
  check(`drop 后 sub 文件夹内 item 数 = ${list.data.total}（期望 2）`, list.data.total === 2);

  // 锁住已移入两张图片的 sub，再把最后一张拖进去。未解锁客户端收不到完整 item.updated，只收到 id 失效通知。
  await server.setLock('folder', 'sub', 'smoke');
  await page.waitForFunction(() => document.querySelectorAll('.card').length === 1);
  // 另一个独立登录会话没有发起端的 HTTP 响应，只能依赖 SSE 失效通知清理旧卡片。
  const observer = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await server.login(observer);
  await observer.locator('.card').waitFor();
  check('旁观客户端初始显示源位置卡片', (await observer.locator('.card').count()) === 1);
  const filename = await cards.locator('.name').textContent();
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/v1/item/batch_update')),
    cards.dragTo(sidebarFolder),
  ]);
  check(
    '拖入锁定文件夹后文件实际移入且原位置不再存在',
    existsSync(path.join(server.library, 'sub', filename)) && !existsSync(path.join(server.library, filename)),
  );
  await page.getByText('暂无素材', { exact: true }).waitFor({ timeout: 5000 });
  check('未解锁时网格不再显示原卡片', (await cards.count()) === 0);
  await observer.getByText('暂无素材', { exact: true }).waitFor({ timeout: 5000 });
  check('旁观客户端经 SSE 失效通知移除原卡片', (await observer.locator('.card').count()) === 0);

  check('页面无致命错误（资源 404 如 favicon/索引中缩略图属预期）', consoleErrors.every((e) => e.includes('404')));
  if (consoleErrors.length) console.log('console errors:', consoleErrors.slice(0, 5));
} catch (e) {
  check(e.message, false);
  if (consoleErrors.length) console.log('console errors:', consoleErrors.slice(0, 8));
  await page?.screenshot({ path: path.join(root, 'tools', '.tmp-dnd-fail.png') }).catch(() => {});
  console.log('截图: hawk-app/tools/.tmp-dnd-fail.png');
} finally {
  await browser?.close();
  await server.close();
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}
