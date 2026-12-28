// 后台下载网页素材，经本机 hawk-app 或 hawk-win 保存。内容脚本只接收目录和显示信息。
import { browser } from 'wxt/browser';
import { uploadItem, createFolder, fetchFolderList, currentTarget } from '../lib/api';
import { recentFolders, type FolderView } from '../lib/folders';
import { notify } from '../lib/notify';
import { downloadMedia } from '../lib/download';
import { mediaSource, type MediaGroup, type MediaSource } from '../lib/media';
import { pixivPages } from '../lib/originals';
import { PAGE_PROGRESS, POPUP_PROGRESS, type SaveProgress, type SaveStep } from '../lib/save-progress';

const MENU_ID = 'hawk-save-image';
const VIDEO_MENU_ID = 'hawk-save-video';
const SAVE_MESSAGE = 'hawk:save-media';
const GET_FOLDERS_MESSAGE = 'hawk:get-folders';
const CREATE_FOLDER_MESSAGE = 'hawk:create-folder';
const NOTIFY_MESSAGE = 'hawk:notify';

/** 各文件夹最近一次保存的时间戳（storage.local 持久化，用于目录按最近使用排序） */
type FolderUsage = Record<string, number>;
const USAGE_KEY = 'folderLastUse';

let foldersCache: FoldersSnapshot | null = null;
let foldersVersion = 0;
const FOLDERS_CACHE_TTL = 30_000;

/** 同一目标、同一失效代次的并发面板请求共用一次目录查询。 */
let foldersPending: { key: string; version: number; promise: Promise<FolderView> } | null = null;

/** 面板首屏快照：MV3 后台空闲 30 秒就被回收，内存缓存随之消失——
 *  落一份到 storage.local，面板一打开就能拿旧树先画，再等这次的实际请求替换。
 *  只做首屏、不承担正确性：放一天以上就不再拿来画，避免展示远古目录 */
interface FoldersSnapshot extends FolderView {
  at: number;
}

const SNAPSHOT_KEY = 'integrationFolders';
const SNAPSHOT_MAX_AGE = 24 * 60 * 60 * 1000;

async function readSnapshot(): Promise<FoldersSnapshot | null> {
  const stored = await browser.storage.local.get(SNAPSHOT_KEY);
  const snapshot = stored[SNAPSHOT_KEY] as FoldersSnapshot | undefined;
  if (!snapshot || !Array.isArray(snapshot.recent) || typeof snapshot.at !== 'number' || Date.now() - snapshot.at > SNAPSHOT_MAX_AGE) {
    return null;
  }
  return snapshot;
}

async function getUsage(key: string): Promise<FolderUsage> {
  const storageKey = `${USAGE_KEY}:${key}`;
  const stored = await browser.storage.local.get(storageKey);
  return (stored[storageKey] as FolderUsage | undefined) ?? {};
}

function invalidateFolders() {
  foldersVersion++;
  foldersCache = null;
}

/** 保存成功后记录时间戳，并作废缓存让下次面板拿到新排序 */
async function recordUsage(id: string, path: string) {
  invalidateFolders();
  const key = `${USAGE_KEY}:${id}`;
  const usage = await getUsage(id);
  usage[path] = Date.now();
  await browser.storage.local.set({ [key]: usage });
  invalidateFolders();
}

/** 原树保持服务端顺序；最近列表单独按保存时间排序，供拖拽面板与选择器共用。 */
async function getFolders(): Promise<FolderView> {
  const target = await currentTarget();
  const key = target.target_id;
  if (foldersCache?.key === key && Date.now() - foldersCache.at < FOLDERS_CACHE_TTL) {
    return { key, folders: foldersCache.folders, recent: foldersCache.recent, targetLabel: target.label };
  }
  if (foldersPending?.key === key && foldersPending.version === foldersVersion) return foldersPending.promise;
  const version = foldersVersion;
  const promise = (async () => {
    const root = await fetchFolderList(target);
    const recent = recentFolders(root, await getUsage(key));
    const at = Date.now();
    const result = { key, folders: root, recent, targetLabel: target.label };
    // 查询期间保存或新建已使结果过期：可返回给原调用方，但不能写回缓存或被后续请求复用。
    if (version === foldersVersion) {
      foldersCache = { ...result, at };
      void browser.storage.local.set({ [SNAPSHOT_KEY]: foldersCache }).catch(() => {});
    }
    return result;
  })();
  foldersPending = { key, version, promise };
  try {
    return await promise;
  } finally {
    if (foldersPending?.promise === promise) foldersPending = null;
  }
}

async function createRootFolder(name: string, expected?: string) {
  const target = await currentTarget(expected);
  await createFolder(target, name);
  invalidateFolders();
  return target.target_id;
}

export default defineBackground(() => {
  browser.runtime.onInstalled.addListener(() => {
    browser.contextMenus.create({
      id: MENU_ID,
      title: '保存到 hawk',
      contexts: ['image'],
    });
    browser.contextMenus.create({
      id: VIDEO_MENU_ID,
      title: '保存到 hawk',
      contexts: ['video'],
      documentUrlPatterns: ['https://*.x.com/*', 'https://*.twitter.com/*', 'https://*.pixiv.net/*'],
    });
  });

  browser.contextMenus.onClicked.addListener(async (info, tab) => {
    const video = info.menuItemId === VIDEO_MENU_ID;
    if (!video && (info.menuItemId !== MENU_ID || !info.srcUrl)) return;
    const src = info.srcUrl ?? '';
    const pageUrl = info.frameUrl || info.pageUrl || tab?.url || '';
    let source = mediaSource(src, pageUrl, info.linkUrl, video ? '' : undefined);
    if (source.kind === 'x-video' && tab?.id !== undefined) {
      const selected = await browser.tabs.sendMessage(tab.id, { type: 'hawk:menu-source', src }, { frameId: info.frameId ?? 0 }).catch(() => null);
      if (selected?.kind === 'x-video') source = selected;
    }
    await saveMedia(source, {}, { tab, frameId: info.frameId });
  });

  // Firefox(MV2) 无 DNR：webRequest blocking 改写防盗链站点的 Referer
  //（URL filter 限定站点表域名，非匹配请求零开销）；Chrome/Safari 走按需注册的 DNR
  if (
    typeof browser.declarativeNetRequest?.updateSessionRules !== 'function' &&
    browser.webRequest?.onBeforeSendHeaders &&
    !browser.webRequest.onBeforeSendHeaders.hasListener(rewriteRefererFirefox)
  ) {
    browser.webRequest.onBeforeSendHeaders.addListener(
      rewriteRefererFirefox,
      {
        urls: REFERER_SITES.flatMap((site) => site.domains.map((d) => `*://*.${d}/*`)),
      },
      ['blocking', 'requestHeaders'],
    );
  }

  // 拖拽保存：content script 经消息转发图片地址 / 索取与新建文件夹
  browser.runtime.onMessage.addListener((message: unknown, sender) => {
    if (isSaveMessage(message)) {
      return saveMedia(message.source, message, sender);
    }
    if (isMessageOfType(message, GET_FOLDERS_MESSAGE)) {
      // cacheOnly：面板首屏，只回上次的快照，不做网络请求
      return (message as { cacheOnly?: unknown }).cacheOnly === true ? readSnapshot() : getFolders();
    }
    if (isCreateMessage(message, CREATE_FOLDER_MESSAGE)) {
      return createRootFolder(message.value, message.targetId);
    }
    if (isNotifyMessage(message)) {
      void notify(message.message); // content script 无 notifications 权限，代为弹出
      return;
    }
  });

  // 弹窗随开随关，只保留进行中的任务，不记录网址、文件或保存历史。
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== POPUP_PROGRESS) return;
    popups.add(port);
    port.onDisconnect.addListener(() => popups.delete(port));
    for (const task of active.values()) sendProgress(port, task);
  });
});

const active = new Map<string, SaveProgress>();
const popups = new Set<Browser.runtime.Port>();

function sendProgress(port: Browser.runtime.Port, task: SaveProgress) {
  // 关闭网页或弹窗可能先于断开事件，不能因此中止保存。
  try { port.postMessage(task); } catch { /* 视图已关闭 */ }
}

function connectPage({ tab, documentId, frameId }: Browser.runtime.MessageSender) {
  if (tab?.id === undefined) return;
  try {
    return browser.tabs.connect(tab.id, { name: PAGE_PROGRESS, ...(documentId ? { documentId } : { frameId: frameId ?? 0 }) });
  } catch { /* 浏览器菜单可能来自不允许注入内容脚本的页面 */ }
}

function messageType(message: unknown): unknown {
  return typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined;
}

function isMessageOfType(message: unknown, type: string): boolean {
  return messageType(message) === type;
}

type SaveOptions = {
  folderPath?: string;
  targetId?: string;
  batchItem?: number;
  group?: MediaGroup;
};

function isSaveMessage(message: unknown): message is SaveOptions & { source: MediaSource } {
  return messageType(message) === SAVE_MESSAGE && typeof (message as { source?: MediaSource }).source?.url === 'string';
}

function isCreateMessage(message: unknown, type: string): message is { type: string; value: string; targetId?: string } {
  return messageType(message) === type && typeof (message as { value?: unknown }).value === 'string';
}

function isNotifyMessage(message: unknown): message is { type: string; message: string } {
  return messageType(message) === NOTIFY_MESSAGE && typeof (message as { message?: unknown }).message === 'string';
}

async function groupItems(source: MediaSource, group: MediaGroup) {
  if (group.site === 'x') return group.items;
  const pages = await pixivPages(source.url, source.pageUrl);
  return pages.map((url): MediaSource => ({ kind: 'image', url, pageUrl: source.pageUrl }));
}

function isVideo(item: MediaSource) {
  return item.kind === 'x-video' || item.kind === 'pixiv-video';
}

async function saveMedia(source: MediaSource, { folderPath, targetId, batchItem, group }: SaveOptions, sender: Browser.runtime.MessageSender) {
  const id = crypto.randomUUID();
  let page = connectPage(sender);
  page?.onDisconnect.addListener(() => {
    void browser.runtime.lastError;
    page = undefined;
  });
  let items = [source];
  let index = 0;
  let saved = 0;
  function report(step: SaveStep) {
    const task: SaveProgress = { id, kind: items[index]?.kind ?? source.kind, index: index + 1, count: items.length, batchItem, ...step };
    if (step.stage === 'done' || step.stage === 'error') active.delete(id);
    else active.set(id, task);
    if (page) sendProgress(page, task);
    for (const popup of popups) sendProgress(popup, task);
  }
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  try {
    report({ stage: 'prepare' });
    // 先锁定本次拖放的库和目录，整组共用这个目标。每次上传都由桌面端核对目标标识。
    let target = await currentTarget(targetId);
    if (group) items = await groupItems(source, group);
    // 只在含视频的任务期间按 Chrome 的建议重置 MV3 后台空闲计时。
    if (import.meta.env.MANIFEST_VERSION === 3 && items.some(isVideo)) {
      keepAlive = setInterval(() => void browser.runtime.getPlatformInfo(), 25_000);
    }
    let failure = '';
    for (const [position, item] of items.entries()) {
      index = position;
      if (group) report({ stage: 'prepare' });
      try {
        await ensureRefererRewrite(item.kind === 'ugoira' ? 'https://i.pximg.net/' : item.url);
        const file = await downloadMedia(item, report);
        report({ stage: 'save', size: file.size });
        // 下载期间短期凭证可能过期。仍绑定首次选中的库，避免切库后传输大文件。
        if (isVideo(item)) target = await currentTarget(target.target_id);
        await uploadItem(target, { file, website: item.pageUrl, folder_path: folderPath });
        saved++;
      } catch (e) {
        if (!group) throw e;
        failure = `第 ${index + 1} 项失败，${e instanceof Error ? e.message : String(e)}`;
        // 单个媒体失效时继续其余项，断开连接或换库时停止。
        try {
          await currentTarget(target.target_id);
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          break;
        }
      }
    }
    if (saved && folderPath) {
      await recordUsage(target.target_id, folderPath).catch(() => {});
    }
    const destination = target.label + (folderPath ? ' / ' + folderPath : '');
    const summary = group ? `整组已保存 ${saved} / ${items.length} 项到 ${destination}` : '已保存到 ' + destination;
    report(failure ? { stage: 'error', saved, error: failure } : { stage: 'done', saved });
    if (batchItem === undefined) await notify(failure ? summary + ' · ' + failure : summary).catch(() => {});
    if (failure) return { error: failure };
    return {};
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    report({ stage: 'error', saved, error });
    if (batchItem === undefined) await notify('保存失败：' + error).catch(() => {});
    return { error };
  } finally {
    clearInterval(keepAlive);
    page?.disconnect();
  }
}

// ---------- 防盗链 Referer 改写 ----------
// 部分图床校验 Referer（如 pixiv 的 i.pximg.net：非 pixiv 来源一律 403），而
// service worker 的 fetch 无法设置跨源 Referer（fetch 规范禁止），只能经请求头
// 改写 API 补上。遇到新防盗链站点往表里加一行即可。
const REFERER_SITES: { domains: string[]; referer: string }[] = [{ domains: ['pximg.net'], referer: 'https://www.pixiv.net/' }];

/** url 命中站点表时返回对应改写规则 */
function refererRewriteFor(url: string): { domains: string[]; referer: string } | undefined {
  try {
    const host = new URL(url).hostname;
    return REFERER_SITES.find((site) => site.domains.some((d) => host === d || host.endsWith(`.${d}`)));
  } catch {
    return undefined;
  }
}

const DNR_RULE_BASE = 1000; // 会话规则 id 基址，避开其他来源的规则
let refererRulesInstalled: Promise<void> | null = null;

/** Chrome/Safari：注册 Referer 改写的 DNR 会话规则（幂等；service worker 重启后规则丢失，会重新注册） */
function installRefererRulesDnr(): Promise<void> {
  const rules: Browser.declarativeNetRequest.Rule[] = REFERER_SITES.map((site, i) => ({
    id: DNR_RULE_BASE + i,
    priority: 1,
    condition: {
      requestDomains: site.domains,
      resourceTypes: ['xmlhttprequest'],
    },
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'Referer', operation: 'set', value: site.referer }],
    },
  }));
  refererRulesInstalled ??= browser.declarativeNetRequest
    .updateSessionRules({
      removeRuleIds: rules.map((r) => r.id),
      addRules: rules,
    })
    .catch((e: unknown) => {
      refererRulesInstalled = null; // 失败不缓存，下次保存重试
      throw e;
    });
  return refererRulesInstalled;
}

/** 下载前确保防盗链站点的 Referer 改写已生效（Firefox 为常驻监听，无需准备） */
async function ensureRefererRewrite(url: string): Promise<void> {
  if (!refererRewriteFor(url)) return;
  if (typeof browser.declarativeNetRequest?.updateSessionRules === 'function') {
    await installRefererRulesDnr();
  }
}

/** Firefox(MV2)：webRequest blocking 改写 Referer（仅站点表内域名命中） */
function rewriteRefererFirefox(details: { url: string; requestHeaders?: { name: string; value?: string }[] }) {
  const rule = refererRewriteFor(details.url);
  if (!rule) return {};
  const headers = (details.requestHeaders ?? []).filter((h) => h.name.toLowerCase() !== 'referer');
  headers.push({ name: 'Referer', value: rule.referer });
  return { requestHeaders: headers };
}
