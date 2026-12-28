// 真实 Chromium + 真实扩展消息链路的文件夹交互冒烟。
// 复用 hawk-app 的 Playwright；为避免误连正在使用的桌面端，只在临时构建副本中替换集成端口。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../hawk-app/node_modules/playwright-core/index.mjs';
import { testTimeline } from './timeline-smoke.mjs';
import { testMotion } from './motion-smoke.mjs';
import { testGroups } from './group-smoke.mjs';

const extensionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifactRoot = path.join(extensionRoot, '.tmp');
const temporaryRoot = path.join(artifactRoot, `ui-smoke-${process.pid}`);
const targetId = '0123456789abcdef';
const switchedTargetId = 'fedcba9876543210';
const testPort = 28401;
const uploads = [];
const created = [];
let activeTargetId = targetId;
let holdFolders = null;
let holdCreate = null;
let folderRequests = 0;
let folderResponses = 0;
let createRequests = 0;
let createResponses = 0;
let statusRequests = 0;
let context;
let page;
let mockServer;
let fixtureServer;

function folder(name, folderPath = name, children = []) {
  return { name, path: folderPath, children, count: 0, modification_time: 0 };
}

const library = folder('测试库', '', [
  folder('灵感', '灵感', [folder('冬季', '灵感/冬季'), folder('2026', '灵感/2026', [folder('海报', '灵感/2026/海报')])]),
  folder('归档', '归档', [folder('冬季', '归档/冬季')]),
  folder('未使用'),
]);

function json(response, value, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function listen(server, port) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
}

async function close(server) {
  if (!server?.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

async function startServers() {
  mockServer = http.createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url, `http://127.0.0.1:${testPort}`);
      if (request.method === 'GET' && url.pathname === '/integration/v1/status') {
        statusRequests++;
        return json(response, { status: 'success', data: { target_id: activeTargetId, token: 'ui-test-token', label: 'UI 测试库' } });
      }
      if (request.headers.authorization !== 'Bearer ui-test-token' || request.headers['x-hawk-target'] !== activeTargetId) {
        return json(response, { status: 'error', error: { message: '凭证错误' } }, 401);
      }
      if (request.method === 'GET' && url.pathname === '/integration/v1/folders') {
        folderRequests++;
        if (holdFolders) {
          const hold = holdFolders;
          holdFolders = null;
          await hold;
        }
        folderResponses++;
        return json(response, { status: 'success', data: library });
      }
      if (request.method === 'POST' && url.pathname === '/integration/v1/folders') {
        const input = JSON.parse((await body(request)).toString('utf8'));
        assert.deepEqual(Object.keys(input), ['name']);
        createRequests++;
        if (holdCreate) {
          const hold = holdCreate;
          holdCreate = null;
          await hold;
        }
        created.push(input.name);
        library.children.push(folder(input.name));
        createResponses++;
        return json(response, { status: 'success' });
      }
      if (request.method === 'POST' && url.pathname === '/integration/v1/items') {
        const form = await new Response(await body(request), {
          headers: { 'content-type': request.headers['content-type'] },
        }).formData();
        const file = form.get('file');
        uploads.push({
          folderPath: form.get('folder_path') ?? '',
          website: form.get('website'),
          bytes: file instanceof File ? file.size : 0,
          media: file instanceof File && ['video/mp4', 'image/gif'].includes(file.type) ? Buffer.from(await file.arrayBuffer()) : undefined,
        });
        return json(response, { status: 'success' });
      }
      return json(response, { status: 'error', error: { message: 'not found' } }, 404);
    })().catch((error) => json(response, { status: 'error', error: { message: String(error) } }, 500));
  });
  await listen(mockServer, testPort);

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
  fixtureServer = http.createServer((request, response) => {
    if (request.url === '/changed') {
      response.writeHead(404);
      response.end();
      return;
    }
    if (request.url === '/image.png') {
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length });
      response.end(png);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html><body style="margin:0;background:#eee"><img id="source" src="/image.png" alt="测试图片" style="position:absolute;left:80px;top:80px;width:120px;height:120px"></body></html>');
  });
  await listen(fixtureServer, 0);
  return `http://127.0.0.1:${fixtureServer.address().port}`;
}

async function chromiumExecutable() {
  const candidates = [process.env.CHROME_BIN, chromium.executablePath()].filter(Boolean);
  const browserRoot = path.resolve(extensionRoot, '../hawk-app/.tmp/browsers');
  try {
    for await (const entry of fs.glob('chromium-*/chrome-win64/chrome.exe', { cwd: browserRoot })) {
      candidates.push(path.join(browserRoot, entry));
    }
  } catch {
    // 没有仓库内浏览器时使用 Playwright 默认安装路径。
  }
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // 尝试下一个候选。
    }
  }
  throw new Error('未找到 Chromium。请运行 npx playwright-core install chromium，或设置 CHROME_BIN。');
}

function domDriver(cdp, mouse) {
  async function containers() {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const result = [root];
    function visit(node) {
      for (const shadow of node.shadowRoots ?? []) {
        result.push(shadow);
        visit(shadow);
      }
      if (node.contentDocument) {
        result.push(node.contentDocument);
        visit(node.contentDocument);
      }
      for (const child of node.children ?? []) visit(child);
    }
    visit(root);
    return result;
  }
  async function all(selector) {
    const ids = new Set();
    for (const container of await containers()) {
      if (!container.nodeId) continue;
      try {
        const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: container.nodeId, selector });
        for (const id of nodeIds) ids.add(id);
      } catch (error) {
        // 面板可能在读取文档与查询 ShadowRoot 之间关闭。
        if (!container.shadowRootType || !String(error).includes('Could not find node with given id')) throw error;
      }
    }
    return [...ids];
  }
  async function wait(selector, count = 1, timeout = 10_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const nodes = await all(selector);
      if (nodes.length >= count) return nodes;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    throw new Error(`等待元素超时：${selector}`);
  }
  async function details(nodeId) {
    const { object } = await cdp.send('DOM.resolveNode', { nodeId });
    try {
      const { result } = await cdp.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function() {
          const rect = this.getBoundingClientRect();
          return {
            text: this.textContent,
            name: this.querySelector('.folder-name, .hawk-drop-row-name, .destination-name')?.textContent,
            parent: this.querySelector('.folder-parent, .hawk-drop-row small')?.textContent,
            path: this.getAttribute('data-path'),
            disabled: this.disabled,
            x: rect.x, y: rect.y, width: rect.width, height: rect.height
          };
        }`,
        returnByValue: true,
      });
      return result.value;
    } finally {
      await cdp.send('Runtime.releaseObject', { objectId: object.objectId });
    }
  }
  async function click(selector, index = 0) {
    const nodes = await wait(selector, index + 1);
    await cdp.send('DOM.scrollIntoViewIfNeeded', { nodeId: nodes[index] });
    const rect = await details(nodes[index]);
    assert(rect.width > 0 && rect.height > 0, `元素不可点击：${selector}`);
    await mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  }
  return { all, wait, details, click };
}

async function waitUntil(check, message, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error(message);
}

try {
  await fs.rm(temporaryRoot, { recursive: true, force: true });
  await fs.mkdir(temporaryRoot, { recursive: true });
  const fixtureOrigin = await startServers();
  const testExtension = path.join(temporaryRoot, 'extension');
  await fs.cp(path.join(extensionRoot, '.output/chrome-mv3'), testExtension, { recursive: true });
  for await (const file of fs.glob(['background.js', 'chunks/*.js'], { cwd: testExtension })) {
    const filePath = path.join(testExtension, file);
    const source = await fs.readFile(filePath, 'utf8');
    if (file === 'background.js') assert(source.includes('27401') && source.includes('27410'), '临时扩展中未找到正式端口常量');
    await fs.writeFile(filePath, source.replaceAll('27401', String(testPort)).replaceAll('27410', String(testPort + 9)));
  }

  context = await chromium.launchPersistentContext(path.join(temporaryRoot, 'profile'), {
    executablePath: await chromiumExecutable(),
    headless: true,
    viewport: { width: 1280, height: 900 },
    args: [`--disable-extensions-except=${testExtension}`, `--load-extension=${testExtension}`],
  });
  const getWorker = async () => context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 15_000 }));
  await getWorker();
  page = context.pages()[0] ?? (await context.newPage());
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${fixtureOrigin}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelector('#source')?.naturalWidth > 0);
  const worker = await getWorker();
  // 当前标签是扩展页时没有内容脚本，切回普通页面后重新连接应能区分页面与桌面端状态。
  const popup = await context.newPage();
  await popup.goto(new URL('/popup.html', worker.url()).href);
  await popup.locator('#status[data-kind="ok"]').waitFor();
  assert.match(await popup.locator('#status').textContent(), /UI 测试库/);
  await popup.locator('#error:visible').waitFor();
  assert.match(await popup.locator('#error').textContent(), /当前页面未加载 hawk/);
  assert(await popup.locator('#collect').isDisabled());
  await page.bringToFront();
  await popup.locator('#check').evaluate((button) => button.click());
  await popup.locator('#collect:enabled').waitFor();
  assert(await popup.locator('#error').isHidden());
  await popup.close();
  console.log('PASS  弹窗区分页面未加载与桌面端连接，刷新状态后恢复收集');

  await worker.evaluate(async (id) => {
    await chrome.storage.local.set({
      [`folderLastUse:${id}`]: { '灵感/冬季': 200, '归档/冬季': 100 },
    });
  }, targetId);

  const cdp = await context.newCDPSession(page);
  const dom = domDriver(cdp, page.mouse);
  async function startDrag() {
    const source = await page.locator('#source').boundingBox();
    assert(source, '测试图片不在视口中');
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(source.x + source.width / 2 + 130, source.y + source.height / 2 + 50, { steps: 14 });
    await dom.wait('.hawk-drop-panel');
  }
  async function dragTo(selector, requiredSelector) {
    await startDrag();
    if (requiredSelector) await dom.wait(requiredSelector);
    const nodes = await dom.wait(selector);
    await cdp.send('DOM.scrollIntoViewIfNeeded', { nodeId: nodes[0] });
    const target = await dom.details(nodes[0]);
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
    await page.mouse.up();
    return target;
  }
  async function search(value) {
    await dom.click('.folder-picker .search');
    await page.keyboard.press('Control+A');
    await page.keyboard.type(value);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const recentTarget = await dragTo('.hawk-drop-row[data-path="灵感/冬季"]');
  assert.equal(recentTarget.name, '冬季');
  assert.equal(recentTarget.parent, '灵感');
  assert(!recentTarget.text.includes('灵感/冬季'));
  await waitUntil(() => uploads.length === 1, '最近文件夹拖拽未保存');
  const recent = await dom.all('.hawk-drop-row');
  assert.equal(recent.length, 0, '保存后面板应关闭');
  assert.equal(uploads[0].folderPath, '灵感/冬季');
  assert(uploads[0].bytes > 0);
  console.log('PASS  最近文件夹显示名称及上级，保存提交完整路径');

  await dragTo('.hawk-drop-choose');
  await dom.wait('.folder-picker[data-ready="true"]');
  assert.equal((await dom.all('.folder-picker footer')).length, 0, '文件夹列表不应预留快捷键说明栏');
  assert.equal((await dom.all('.folder-row[data-path="灵感/2026"]')).length, 0, '首次打开应只展示顶层和最近项');
  await dom.click('.folder-row[data-path="灵感"] .folder-disclosure');
  await dom.click('.folder-row[data-path="灵感/2026"] .folder-disclosure');
  const poster = (await dom.wait('.folder-row[data-path="灵感/2026/海报"]'))[0];
  const posterDetails = await dom.details(poster);
  assert.equal(posterDetails.name, '海报');
  assert.equal(posterDetails.parent, '2026');
  assert(!posterDetails.text.includes('灵感/2026/海报'));
  await page.screenshot({ path: path.join(artifactRoot, 'ui-smoke-picker.png') });
  await dom.click('.collapse-all');
  assert.equal((await dom.all('.folder-row[data-path="灵感/2026"]')).length, 0);
  await dom.click('.folder-row[data-path="灵感"] .folder-disclosure');
  assert.equal((await dom.all('.folder-row[data-path="灵感/2026/海报"]')).length, 0);
  await waitUntil(async () => {
    const value = await worker.evaluate(async (id) => {
      const key = `folderPickerExpanded:${id}`;
      return (await chrome.storage.local.get(key))[key] ?? [];
    }, targetId);
    return value.includes('灵感') && !value.includes('灵感/2026');
  }, '折叠状态未持久化');
  console.log('PASS  初始仅顶层，按需展开、一键收起和按库记忆分支');

  await search('冬季');
  const matches = await dom.wait('.folder-row[data-kind="folder"]', 2);
  assert.equal(matches.length, 2);
  const winterRows = await Promise.all(matches.map((node) => dom.details(node)));
  assert.deepEqual(winterRows.map((row) => row.name), ['冬季', '冬季']);
  assert.deepEqual(new Set(winterRows.map((row) => row.parent)), new Set(['灵感', '归档']));
  await search('新收藏');
  await dom.click('.folder-create[data-create="新收藏"]');
  await waitUntil(() => uploads.length === 2 && created.length === 1, '选择器新建文件夹未保存');
  assert.equal(created[0], '新收藏');
  assert.equal(uploads[1].folderPath, '新收藏');
  console.log('PASS  搜索支持同名项父级提示，新建文件夹后继续保存');

  await waitUntil(async () => {
    const usage = await worker.evaluate(async (id) => {
      const stored = await chrome.storage.local.get(`folderLastUse:${id}`);
      return stored[`folderLastUse:${id}`] ?? {};
    }, targetId);
    return usage['新收藏'] > 0;
  }, '首次使用的目录未记录最近时间');
  await dragTo('.hawk-drop-choose', '.hawk-drop-row[data-path="新收藏"]');
  await dom.wait('.folder-picker[data-ready="true"]');
  await dom.wait('.folder-row[data-path="灵感/2026"]');
  assert.equal((await dom.all('.folder-row[data-path="灵感/2026/海报"]')).length, 0, '重新打开后折叠状态丢失');
  await search('灵感/不存在');
  assert.equal((await dom.all('.folder-row')).length, 0, '路径搜索不应提供无效的新建项');
  await search('灵感 海报');
  const posterResult = await dom.details((await dom.wait('.folder-row[data-kind="folder"]'))[0]);
  assert.equal(posterResult.parent, '灵感 › 2026');
  await search('2026/海报');
  await dom.click('.folder-row[data-path="灵感/2026/海报"]');
  await waitUntil(() => uploads.length === 3, '深层文件夹选择未保存');
  assert.equal(uploads[2].folderPath, '灵感/2026/海报');
  console.log('PASS  首次使用完成后，下一次拖拽立即显示最近目录');
  console.log('PASS  重新打开保留折叠，搜索可选择并保存到深层目录');

  await dragTo('.hawk-drop-create');
  await dom.wait('.hawk-drop-create-input');
  await page.keyboard.type('直接新建');
  await page.keyboard.press('Enter');
  await waitUntil(() => uploads.length === 4 && created.length === 2, '直接新建文件夹流程回归');
  assert.equal(created[1], '直接新建');
  assert.equal(uploads[3].folderPath, '直接新建');
  console.log('PASS  原有拖放命名与回车保存流程保持可用');

  const tabId = await worker.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab) => tab.url === url)?.id;
  }, `${fixtureOrigin}/`);
  assert(Number.isInteger(tabId), '未找到测试标签页');
  async function collectPage() {
    await (await getWorker()).evaluate(async ({ tabId: id, targetId: idTarget }) => {
      await chrome.tabs.sendMessage(id, { type: 'hawk:collect-page', targetId: idTarget });
    }, { tabId, targetId: activeTargetId });
  }
  await collectPage();
  await dom.wait('.destination:not([disabled])');
  await dom.click('.images button');
  assert.equal((await dom.details((await dom.wait('.toolbar .count'))[0])).text, '已选 1 / 1');
  assert.equal((await dom.details((await dom.wait('.save'))[0])).text, '保存');
  await dom.click('.destination');
  await dom.wait('.folder-picker[data-ready="true"]');
  await search('冬季');
  await dom.click('.folder-row[data-path="归档/冬季"]');
  const selectedDestination = (await dom.wait('.destination'))[0];
  const destinationDetails = await dom.details(selectedDestination);
  assert.equal(destinationDetails.name, '冬季');
  assert(!destinationDetails.text.includes('归档/冬季'));
  await dom.click('.destination');
  await dom.wait('.folder-picker[data-ready="true"]');
  await dom.wait('.folder-row.active[data-path="归档/冬季"][aria-level="2"]');
  await page.keyboard.press('ArrowLeft');
  await dom.wait('.folder-row.active[data-path="归档"]');
  await page.keyboard.press('ArrowRight');
  await dom.wait('.folder-row.active[data-path="归档/冬季"]');
  await page.keyboard.press('Escape');
  await waitUntil(async () => (await dom.all('.folder-picker')).length === 0, '未退出批量选择器');
  await dom.click('.save');
  await waitUntil(() => uploads.length === 5, '批量收集未保存到所选目录');
  assert.equal(uploads[4].folderPath, '归档/冬季');
  assert.equal(uploads[4].website, `${fixtureOrigin}/`);
  assert.deepEqual(errors, []);
  console.log('PASS  批量收集复用选择器，目标按钮只显示短名称');
  console.log(`PASS  完成 ${uploads.length} 次真实 multipart 保存，无页面异常`);

  // 首开没有页面缓存时，目录请求等待期间 Esc 必须取消，响应后不能再弹出选择器。
  activeTargetId = switchedTargetId;
  await (await getWorker()).evaluate(() => chrome.storage.local.remove('integrationFolders'));
  await page.reload({ waitUntil: 'networkidle' });
  let releaseFolders;
  holdFolders = new Promise((resolve) => {
    releaseFolders = resolve;
  });
  const requestsBefore = folderRequests;
  const responsesBefore = folderResponses;
  await dragTo('.hawk-drop-choose');
  await waitUntil(() => folderRequests > requestsBefore, '首开目录请求未发出');
  await page.keyboard.press('Escape');
  releaseFolders();
  await waitUntil(() => folderResponses > responsesBefore, '首开目录请求未结束');
  await page.waitForTimeout(100);
  assert.equal((await dom.all('.folder-picker')).length, 0, '取消后仍打开了选择器');
  assert.equal((await dom.all('.hawk-drop-panel')).length, 0, '取消后仍保留了拖拽面板');
  console.log('PASS  首次目录加载等待期间可通过 Esc 取消');

  // 首开选择器绑定返回的库标识；打开后切库，保存必须被拒绝而不是写入新库。
  await (await getWorker()).evaluate(() => chrome.storage.local.remove('integrationFolders'));
  await page.reload({ waitUntil: 'networkidle' });
  await dragTo('.hawk-drop-choose');
  await dom.wait('.folder-picker[data-ready="true"]');
  const uploadsBefore = uploads.length;
  const statusesBefore = statusRequests;
  activeTargetId = targetId;
  await dom.click('.folder-row[data-path="未使用"]');
  await waitUntil(() => statusRequests > statusesBefore, '切库后的目标校验未执行');
  await page.waitForTimeout(100);
  assert.equal(uploads.length, uploadsBefore, '切库后旧选择器写入了新素材库');
  console.log('PASS  首开选择器绑定素材库，切库后拒绝写入');

  await dragTo('.hawk-drop-choose');
  await dom.wait('.folder-picker[data-ready="true"]');
  await (await getWorker()).evaluate(() => chrome.storage.local.set({ dragEnabled: false }));
  await waitUntil(async () => (await dom.all('.folder-picker')).length === 0, '停用拖拽后选择器未关闭');
  assert.equal((await dom.all('.hawk-drop-panel')).length, 0, '停用拖拽后面板未关闭');
  await (await getWorker()).evaluate(() => chrome.storage.local.set({ dragEnabled: true }));
  console.log('PASS  外部停用拖拽会关闭待选择弹窗并丢弃待保存图片');

  await (await getWorker()).evaluate(() => chrome.storage.local.remove('integrationFolders'));
  await page.reload({ waitUntil: 'networkidle' });
  await dragTo('.hawk-drop-choose');
  await dom.wait('.folder-picker[data-ready="true"]');
  await search('取消创建');
  let releaseCreate;
  holdCreate = new Promise((resolve) => {
    releaseCreate = resolve;
  });
  const createRequestsBefore = createRequests;
  const createResponsesBefore = createResponses;
  const uploadsBeforeCreate = uploads.length;
  await dom.click('.folder-create[data-create="取消创建"]');
  await waitUntil(() => createRequests > createRequestsBefore, '新建请求未发出');
  await page.keyboard.press('Escape');
  releaseCreate();
  await waitUntil(() => createResponses > createResponsesBefore, '新建请求未结束');
  await page.waitForTimeout(100);
  assert.equal(uploads.length, uploadsBeforeCreate, '取消新建等待后仍保存了图片');
  assert.equal((await dom.all('.hawk-drop-panel')).length, 0, '取消新建等待后面板未关闭');
  console.log('PASS  新建等待期间可通过 Esc 取消后续保存');

  await (await getWorker()).evaluate((id) => chrome.storage.local.remove(`folderPickerExpanded:${id}`), targetId);
  await dragTo('.hawk-drop-choose');
  await dom.wait('.folder-picker[data-ready="true"]');
  await dom.click('.folder-row[data-path="灵感"] .folder-disclosure');
  await dom.click('.folder-row[data-path="灵感/2026"] .folder-disclosure');
  await dom.click('.folder-row[data-path="灵感/2026"] .folder-disclosure');
  await page.keyboard.press('ArrowDown');
  const nextActive = await dom.details((await dom.wait('.folder-row.active'))[0]);
  assert.equal(nextActive.path, '归档');
  await page.keyboard.press('ArrowUp');
  const currentActive = await dom.details((await dom.wait('.folder-row.active'))[0]);
  assert.equal(currentActive.path, '灵感/2026');
  const uploadsBeforeKeyboard = uploads.length;
  await page.keyboard.press('Enter');
  await waitUntil(() => uploads.length > uploadsBeforeKeyboard, '折叠后键盘选择未保存');
  assert.equal(uploads[uploads.length - 1].folderPath, '灵感/2026');
  assert.deepEqual(errors, []);
  console.log('PASS  鼠标折叠后可继续用方向键与 Enter 选择');

  await page.locator('#source').evaluate((image) => image.remove());
  await collectPage();
  const emptyStatus = await dom.details((await dom.wait('dialog.empty [role="status"]'))[0]);
  assert.equal(emptyStatus.text, '本页暂无可收集的素材');
  for (const selector of ['.toolbar', 'footer']) {
    const control = await dom.details((await dom.wait(`dialog.empty ${selector}`))[0]);
    assert.equal(control.height, 0, '空页面不应保留批量操作栏');
  }
  await dom.click('dialog.empty .close');
  await waitUntil(async () => (await dom.all('dialog.empty')).length === 0, '空面板关闭失败');
  assert.deepEqual(errors, []);
  console.log('PASS  空页面仅显示状态，隐藏选择和保存控件');

  // 不通过 CDP 把目标滚进视口。拖着图片停在最近列表边缘，等最后一行移到指针下。
  const projects = Array.from({ length: 1200 }, (_, i) => folder(`项目 ${i + 1}`, `图库/项目 ${i + 1}`));
  library.children.push(folder('图库', '图库', projects));
  activeTargetId = '1234567890abcdef';
  await (await getWorker()).evaluate(async ({ id, paths }) => {
    await chrome.storage.local.remove('integrationFolders');
    await chrome.storage.local.set({
      [`folderLastUse:${id}`]: Object.fromEntries(paths.map((path, i) => [path, 16 - i])),
    });
  }, { id: activeTargetId, paths: projects.slice(0, 16).map((item) => item.path) });
  await page.reload({ waitUntil: 'networkidle' });
  const beforeScroll = uploads.length;
  await startDrag();
  await dom.wait('.hawk-drop-row', 16);
  const listRect = await dom.details((await dom.wait('.hawk-drop-rows'))[0]);
  await page.mouse.move(listRect.x + 80, listRect.y + listRect.height - 15, { steps: 12 });
  await dom.wait('.hawk-drop-row.hawk-drop-over[data-path="图库/项目 16"]');
  await page.screenshot({ path: path.join(artifactRoot, 'ui-smoke-drag.png') });
  await page.mouse.up();
  await waitUntil(() => uploads.length === beforeScroll + 1, '边缘滚动后投放未保存');
  assert.equal(uploads[beforeScroll].folderPath, '图库/项目 16');
  console.log('PASS  拖拽停在最近列表边缘自动滚动，可投到第 16 项');

  await dragTo('.hawk-drop-choose');
  await dom.wait('.folder-picker[data-ready="true"]');
  await dom.click('.folder-row[data-path="图库"] .folder-disclosure');
  assert((await dom.all('.folder-row')).length < 100, '大目录不应一次创建所有子行');
  const list = await dom.details((await dom.wait('.folder-list'))[0]);
  await page.mouse.move(list.x + 100, list.y + 100);
  await page.mouse.wheel(0, 3000);
  await dom.wait('.folder-row[data-path="图库/项目 80"]');
  await dom.click('.collapse-all');
  await search('图库/项目 1');
  const exact = await dom.details((await dom.wait('.folder-row.active'))[0]);
  assert.equal(exact.path, '图库/项目 1', '最近使用的部分匹配不能盖过完整路径');
  await search('图库 1200');
  await page.keyboard.press('Enter');
  await waitUntil(() => uploads.length === beforeScroll + 2, '末尾子目录搜索未保存');
  assert.equal(uploads[beforeScroll + 1].folderPath, '图库/项目 1200');
  console.log('PASS  1200 个子目录分批渲染，收起后直接搜索并保存到末项');

  await collectPage();
  await dom.click('.destination:not([disabled])');
  await dom.wait('.folder-picker[data-ready="true"]');
  await search('图库/项目 1200');
  await page.keyboard.press('Enter');
  await waitUntil(async () => (await dom.all('.folder-picker')).length === 0, '选择保存位置后未关闭');
  await dom.click('.destination');
  await dom.wait('.folder-row.active[data-path="图库/项目 1200"]');
  assert((await dom.all('.folder-row')).length < 100, '重新选择不应一次创建原位置前的所有子行');
  console.log('PASS  批量收集重新打开时可定位到末项，首屏仍按需渲染');

  await page.reload({ waitUntil: 'networkidle' });
  const image = page.locator('#source');
  const beforeGestures = uploads.length;
  await image.evaluate((img) => {
    img.draggable = false;
    img.onclick = () => { img.dataset.clicked = 'true'; };
    const text = document.createElement('div');
    text.id = 'text';
    text.textContent = '网页自己的拖动项';
    text.draggable = true;
    text.ondragend = () => { text.dataset.finished = 'true'; };
    document.body.append(text);
  });
  async function startGesture(locator, distance) {
    const { x, y, width, height } = await locator.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + distance, y + height / 2, { steps: 12 });
  }
  await image.click();
  assert.equal(await image.getAttribute('data-clicked'), 'true', '普通点击应留给网页');
  await startGesture(image, 20);
  assert.equal((await dom.all('.hawk-drop-panel')).length, 0, '短距离移动误触发了投放面板');
  await page.mouse.up();
  await startGesture(image, 130);
  await dom.wait('.hawk-drop-panel');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal((await dom.all('.hawk-drop-panel')).length, 0, 'Esc 未收起投放面板');
  const text = page.locator('#text');
  await startGesture(text, 130);
  assert.equal((await dom.all('.hawk-drop-panel')).length, 0, '非图片拖动误触发了投放面板');
  await page.mouse.up();
  await waitUntil(async () => (await text.getAttribute('data-finished')) === 'true', '网页自己的拖拽未完成');
  assert.equal(uploads.length, beforeGestures, '点击、短移、取消或非图片拖动误保存了图片');
  console.log('PASS  保留普通点击和网页非图片拖动，短移和 Esc 不保存');

  async function expectRootDrop(label) {
    const count = uploads.length;
    await dragTo('.hawk-drop-zone');
    await waitUntil(() => uploads.length === count + 1, label + '未保存');
    assert.equal(uploads[count].folderPath, '');
    assert(uploads[count].bytes > 0);
    assert.equal((await dom.all('.hawk-drop-panel')).length, 0);
    console.log('PASS  ' + label);
  }
  await expectRootDrop('draggable=false 图片可投放到根目录');
  await image.evaluate((img) => {
    img.dataset.clicked = 'false';
    img.addEventListener('pointerdown', (event) => {
      img.setPointerCapture(event.pointerId);
      img.src = '/changed';
    }, { once: true });
  });
  await expectRootDrop('页面捕获鼠标并替换图片时保存按下时的图片');
  assert.equal(await image.getAttribute('data-clicked'), 'false', '投放后误触发原图点击');
  await image.evaluate((img) => {
    img.src = '/image.png';
    img.draggable = true;
    img.addEventListener('dragstart', (event) => event.preventDefault(), { once: true });
    return img.decode();
  });
  await expectRootDrop('网页取消 dragstart 后仍可投放');
  await image.evaluate((img) => {
    const link = document.createElement('a');
    link.href = '#details';
    link.style.cssText = img.style.cssText;
    img.style.position = 'static';
    img.style.pointerEvents = 'none';
    img.replaceWith(link);
    link.append(img);
  });
  await expectRootDrop('链接接管鼠标事件的图片仍可投放');
  await image.evaluate((img) => {
    img.style.position = 'absolute';
    img.style.pointerEvents = '';
    const host = document.createElement('div');
    img.parentElement.replaceWith(host);
    host.attachShadow({ mode: 'open' }).append(img);
  });
  await expectRootDrop('开放 Shadow DOM 内的图片可投放');
  await image.evaluate((img) => {
    const viewer = document.createElement('dialog');
    viewer.style.cssText = 'width: 100vw; height: 100vh; max-width: none; max-height: none; margin: 0; border: 0; padding: 0; transform: translateZ(0)';
    document.body.append(viewer);
    viewer.append(img);
    viewer.showModal();
  });
  await expectRootDrop('网页用模态弹窗展示大图时，投放面板仍可见且能接收图片');
  assert.equal(uploads.length, beforeGestures + 6, '每次投放应只保存一次');
  await testTimeline({ context, page, dom, getWorker, uploads, waitUntil, dragTo, collectPage });
  await testMotion({ page, dom, getWorker, uploads, waitUntil, dragTo, collectPage });
  await testGroups({ page, dom, getWorker, uploads, waitUntil, startDrag, dragTo, search, artifactRoot,
    switchLibrary: () => { activeTargetId = switchedTargetId; } });
  assert.deepEqual(errors, []);
} catch (error) {
  if (page) await page.screenshot({ path: path.join(artifactRoot, 'ui-smoke-failure.png') }).catch(() => {});
  throw error;
} finally {
  await context?.close();
  await close(mockServer);
  await close(fixtureServer);
  await fs.rm(temporaryRoot, { recursive: true, force: true });
}
