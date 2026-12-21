// 后台下载网页图片，经本机 hawk-app 或 hawk-win 保存。内容脚本只接收目录和显示信息。
import { browser } from 'wxt/browser';
import { uploadItem, createFolder, fetchFolderList, currentTarget, type FolderNode } from '../lib/api';
import { recentFolders, type FolderView } from '../lib/folders';
import { notify } from '../lib/notify';

const MENU_ID = 'hawk-save-image';
const SAVE_MESSAGE = 'hawk:save-image';
const GET_FOLDERS_MESSAGE = 'hawk:get-folders';
const CREATE_FOLDER_MESSAGE = 'hawk:create-folder';
const NOTIFY_MESSAGE = 'hawk:notify';

/** 各文件夹最近一次保存的时间戳（storage.local 持久化，用于目录按最近使用排序） */
type FolderUsage = Record<string, number>;
const USAGE_KEY = 'folderLastUse';

let foldersCache: { key: string; folders: FolderNode; recent: FolderNode[]; at: number } | null = null;
let foldersVersion = 0;
const FOLDERS_CACHE_TTL = 30_000;

type FoldersResult = FolderView;

/** 同一目标、同一失效代次的并发面板请求共用一次目录查询。 */
let foldersPending: { key: string; version: number; promise: Promise<FoldersResult> } | null = null;

/** 面板首屏快照：MV3 后台空闲 30 秒就被回收，内存缓存随之消失——
 *  落一份到 storage.local，面板一打开就能拿旧树先画，再等这次的实际请求替换。
 *  只做首屏、不承担正确性：放一天以上就不再拿来画，避免展示远古目录 */
interface FoldersSnapshot extends FoldersResult {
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
async function getFolders(): Promise<FoldersResult> {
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
      foldersCache = { key, folders: root, recent, at };
      void browser.storage.local.set({ [SNAPSHOT_KEY]: { ...result, at } }).catch(() => {});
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
      title: '保存图片到 hawk',
      contexts: ['image'],
    });
  });

  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== MENU_ID || !info.srcUrl) {
      return;
    }
    void saveImage(info.srcUrl, tab?.url);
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
  browser.runtime.onMessage.addListener((message: unknown) => {
    if (isSaveMessage(message)) {
      return saveImage(message.url, message.pageUrl, message.folderPath, message.targetId, message.silent === true);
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
});

function messageType(message: unknown): unknown {
  return typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined;
}

function isMessageOfType(message: unknown, type: string): boolean {
  return messageType(message) === type;
}

function isSaveMessage(message: unknown): message is {
  type: string;
  url: string;
  pageUrl?: string;
  folderPath?: string;
  targetId?: string;
  silent?: boolean;
} {
  return messageType(message) === SAVE_MESSAGE && typeof (message as { url?: unknown }).url === 'string';
}

function isCreateMessage(message: unknown, type: string): message is { type: string; value: string; targetId?: string } {
  return messageType(message) === type && typeof (message as { value?: unknown }).value === 'string';
}

function isNotifyMessage(message: unknown): message is { type: string; message: string } {
  return messageType(message) === NOTIFY_MESSAGE && typeof (message as { message?: unknown }).message === 'string';
}

async function saveImage(srcUrl: string, pageUrl?: string, folderPath?: string, expected?: string, silent = false) {
  try {
    const target = await currentTarget(expected);
    if (!srcUrl.startsWith('data:image/') && !/^https?:\/\//.test(srcUrl)) {
      throw new Error('不支持的图片地址');
    }
    await ensureRefererRewrite(srcUrl);
    const res = await fetch(srcUrl, {
      credentials: 'omit',
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error('扩展下载失败：HTTP ' + res.status + '（' + new URL(srcUrl).host + '）');
    await uploadItem(target, {
      file: await res.blob(),
      website: pageUrl,
      folder_path: folderPath,
    });
    if (folderPath) {
      await recordUsage(target.target_id, folderPath).catch(() => {});
    }
    if (!silent) await notify('已保存到 ' + target.label + (folderPath ? ' / ' + folderPath : '')).catch(() => {});
    return {};
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    if (!silent) await notify('保存失败：' + error).catch(() => {});
    return { error };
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
