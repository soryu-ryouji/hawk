// 共享图片加载器：fetch + AbortController + ObjectURL，替代 <img src> 直链。
// - 同一 URL 的在途请求合并；最后一个订阅者释放时确定性取消（abort / 清退避计时器）。
// - 有界并发 + 优先级队列：当前预览原图（critical）优先，并保留独立槽位，不被缩略图队列占满；
//   预览邻页缩略图（high）优先于可见网格（normal）和视口外预热（low）。
// - 失败按指数退避重试，退避等待不占并发槽；主动取消解析为 cancelled，不报错、不重试。
// - 请求始终复用同一 URL 与默认缓存模式，不拼接 cache-bust 参数，继续使用 Chromium HTTP 缓存
//   （缩略图/原图带 immutable，错误响应 no-store）。

export type ImagePriority = 'critical' | 'high' | 'normal' | 'low';

export interface ImageLoadOptions {
  /** 调度优先级：critical（当前预览原图）优先且保留独立并发槽位；默认 normal */
  priority?: ImagePriority;
  /** 失败后最大重试次数（不含首次），默认 0 */
  retries?: number;
  /** 首次重试退避时长（毫秒），之后指数翻倍，默认 500 */
  retryDelayMs?: number;
  /** 404 是否重试：新入库素材的缩略图生成完成前会暂时 404 */
  retryNotFound?: boolean;
}

/** 主动取消不是错误：调用方据 cancelled 静默结束，不展示失败也不自动重试。 */
export type ImageLoadResult = { status: 'loaded'; url: string } | { status: 'cancelled' };

export interface ImageHandle {
  readonly url: string;
  readonly promise: Promise<ImageLoadResult>;
  /** 更新本订阅的优先级，共享请求取所有订阅的最高优先级。 */
  setPriority(priority: ImagePriority): void;
  /** 收到素材更新时提前结束缩略图 404 退避，沿用剩余重试次数。 */
  wakeNotFound(): void;
  /** 幂等；最后一个订阅者释放时取消在途请求或回收 ObjectURL */
  release(): void;
}

export interface ImageLoaderDeps {
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  /** 总并发上限，默认 6 */
  maxConcurrent?: number;
  /** 为 critical 优先级（当前预览原图）保留的并发槽位数，默认 1（至少保留一个其他槽位） */
  reservedCriticalSlots?: number;
}

export class ImageLoadError extends Error {
  constructor(
    message: string,
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ImageLoadError';
  }
}

/** 图片请求不使用 Range。写回原件或复制时还要核对所选位置的字节数。 */
export async function readImageBlob(response: Response, expectedSize?: number): Promise<Blob> {
  if (response.status !== 200 || response.headers?.has('Content-Range')) {
    await response.body?.cancel().catch(() => {});
    throw new ImageLoadError(`图片获取失败（HTTP ${response.status}）`, response.status);
  }
  const blob = await response.blob();
  if (!blob.size || (expectedSize !== undefined && blob.size !== expectedSize)) {
    throw new ImageLoadError('图片数据不完整，请刷新后重试', response.status);
  }
  return blob;
}

export const DEFAULT_MAX_CONCURRENT = 6;
export const DEFAULT_RESERVED_CRITICAL_SLOTS = 1;
export const MAX_RETRY_DELAY_MS = 5000;

/** 缩略图：网格可见卡片、检查器等。首次生成期间 404 可退避重试。 */
export const THUMBNAIL_LOAD_OPTIONS: Readonly<ImageLoadOptions> = {
  priority: 'normal',
  retries: 3,
  retryDelayMs: 500,
  retryNotFound: true,
};

/** 预览邻页缩略图：与当前原图同处预览层，优先于背景网格缩略图，但不占用原图保留槽位。 */
export const PREVIEW_THUMBNAIL_LOAD_OPTIONS: Readonly<ImageLoadOptions> = {
  ...THUMBNAIL_LOAD_OPTIONS,
  priority: 'high',
};

/** 原图：仅当前预览页 / 图片编辑窗口请求，最高优先级（保留槽位）；404 视为真实缺失，不重试。 */
export const ORIGINAL_LOAD_OPTIONS: Readonly<ImageLoadOptions> = {
  priority: 'critical',
  retries: 2,
  retryDelayMs: 500,
};

const PRIORITY_RANK: Record<ImagePriority, number> = { low: 0, normal: 1, high: 2, critical: 3 };

interface Subscriber {
  priority: ImagePriority;
  retries: number;
  retryDelayMs: number;
  retryNotFound: boolean;
  settled: boolean;
  released: boolean;
  resolve: (result: ImageLoadResult) => void;
  reject: (error: Error) => void;
}

type EntryState = 'queued' | 'loading' | 'waiting' | 'waiting-not-found' | 'done' | 'failed' | 'cancelled';

interface Entry {
  url: string;
  state: EntryState;
  subscribers: Set<Subscriber>;
  controller: AbortController | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  objectUrl: string | null;
  priority: ImagePriority;
  retries: number;
  retryDelayMs: number;
  retryNotFound: boolean;
}

export function createImageLoader(deps: ImageLoaderDeps = {}) {
  const fetchImpl = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const createObjectURL = deps.createObjectURL ?? ((blob: Blob) => globalThis.URL.createObjectURL(blob));
  const revokeObjectURL = deps.revokeObjectURL ?? ((url: string) => globalThis.URL.revokeObjectURL(url));
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
  const reservedCriticalSlots = Math.min(maxConcurrent - 1, Math.max(0, deps.reservedCriticalSlots ?? DEFAULT_RESERVED_CRITICAL_SLOTS));
  const nonCriticalCapacity = Math.max(1, maxConcurrent - reservedCriticalSlots);

  const entries = new Map<string, Entry>();
  const queue: Entry[] = [];
  const active = new Set<Entry>();
  let lowScheduled = false;

  function syncEntryOptions(entry: Entry): void {
    let priority: ImagePriority = 'low';
    let retries = 0;
    let retryDelayMs = Number.POSITIVE_INFINITY;
    let retryNotFound = false;
    for (const sub of entry.subscribers) {
      if (PRIORITY_RANK[sub.priority] > PRIORITY_RANK[priority]) priority = sub.priority;
      retries = Math.max(retries, sub.retries);
      retryDelayMs = Math.min(retryDelayMs, sub.retryDelayMs);
      retryNotFound ||= sub.retryNotFound;
    }
    if (entry.subscribers.size > 0) {
      entry.priority = priority;
      entry.retries = retries;
      entry.retryDelayMs = Number.isFinite(retryDelayMs) ? retryDelayMs : 500;
      entry.retryNotFound = retryNotFound;
    }
  }

  function pump(allowLow = false): void {
    while (active.size < maxConcurrent && queue.length > 0) {
      // 优先级会随滚动变化。保留入队顺序，每次只找最早的最高优先级请求。
      let next = 0;
      for (let i = 1; i < queue.length; i++) {
        if (PRIORITY_RANK[queue[i].priority] > PRIORITY_RANK[queue[next].priority]) next = i;
      }
      const entry = queue[next];
      if (entry.priority !== 'critical') {
        let nonCriticalActive = 0;
        for (const running of active) {
          if (running.priority !== 'critical') nonCriticalActive++;
        }
        if (nonCriticalActive >= nonCriticalCapacity) return;
      }
      // 网格按行挂载，首行可能在视口上方。等本轮可见卡片入队后再用空闲槽预热。
      if (entry.priority === 'low' && !allowLow) {
        if (!lowScheduled) {
          lowScheduled = true;
          queueMicrotask(() => {
            lowScheduled = false;
            pump(true);
          });
        }
        return;
      }
      queue.splice(next, 1);
      void run(entry);
    }
  }

  function cancelEntry(entry: Entry): void {
    entry.state = 'cancelled';
    if (entries.get(entry.url) === entry) entries.delete(entry.url);
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
    if (entry.retryTimer !== null) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    const controller = entry.controller;
    entry.controller = null;
    controller?.abort();
  }

  function releaseSubscriber(entry: Entry, sub: Subscriber): void {
    if (sub.released) return;
    sub.released = true;
    if (!entry.subscribers.delete(sub)) return;
    if (!sub.settled) {
      sub.settled = true;
      sub.resolve({ status: 'cancelled' });
    }
    if (entry.subscribers.size > 0) {
      syncEntryOptions(entry);
      return;
    }
    if (entry.state === 'done' && entry.objectUrl) {
      revokeObjectURL(entry.objectUrl);
    }
    cancelEntry(entry);
  }

  function requeue(entry: Entry): void {
    if (entry.retryTimer === null) return;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
    entry.state = 'queued';
    queue.push(entry);
    pump();
  }

  function handleFailure(entry: Entry, error: unknown): void {
    const status = error instanceof ImageLoadError ? error.status : 0;
    const retryable = status === 0 || status === 408 || status === 429 || status >= 500 || (status === 404 && entry.retryNotFound);
    if (retryable && entry.attempts < entry.retries) {
      entry.attempts++;
      const delay = Math.min(entry.retryDelayMs * 2 ** (entry.attempts - 1), MAX_RETRY_DELAY_MS);
      entry.state = status === 404 ? 'waiting-not-found' : 'waiting';
      entry.retryTimer = setTimeout(() => requeue(entry), delay);
      return;
    }
    entry.state = 'failed';
    if (entries.get(entry.url) === entry) entries.delete(entry.url);
    const failure = error instanceof ImageLoadError ? error : new ImageLoadError('图片加载失败', 0, { cause: error });
    for (const sub of [...entry.subscribers]) {
      sub.settled = true;
      sub.reject(failure);
    }
    entry.subscribers.clear();
  }

  async function run(entry: Entry): Promise<void> {
    entry.state = 'loading';
    active.add(entry);
    const controller = new AbortController();
    entry.controller = controller;
    try {
      // 默认 cache 模式：复用 Chromium HTTP 缓存（immutable 成功响应 / no-store 错误响应）。
      const res = await fetchImpl(entry.url, { signal: controller.signal, cache: 'default' });
      if (controller.signal.aborted || entries.get(entry.url) !== entry) return;
      const blob = await readImageBlob(res);
      if (controller.signal.aborted || entries.get(entry.url) !== entry) return;
      const objectUrl = createObjectURL(blob);
      entry.objectUrl = objectUrl;
      entry.state = 'done';
      entry.attempts = 0;
      for (const sub of [...entry.subscribers]) {
        sub.settled = true;
        sub.resolve({ status: 'loaded', url: objectUrl });
      }
    } catch (error) {
      // 主动取消产生的 abort / 读取中断不报错、不重试。
      if (controller.signal.aborted || entries.get(entry.url) !== entry) return;
      handleFailure(entry, error);
    } finally {
      if (entry.controller === controller) entry.controller = null;
      active.delete(entry);
      pump();
    }
  }

  function acquire(url: string, options: ImageLoadOptions = {}): ImageHandle {
    let entry = entries.get(url);
    if (!entry) {
      entry = {
        url,
        state: 'queued',
        subscribers: new Set(),
        controller: null,
        retryTimer: null,
        attempts: 0,
        objectUrl: null,
        priority: options.priority ?? 'normal',
        retries: options.retries ?? 0,
        retryDelayMs: options.retryDelayMs ?? 500,
        retryNotFound: options.retryNotFound ?? false,
      };
      entries.set(url, entry);
      queue.push(entry);
    }
    let resolveSub!: (result: ImageLoadResult) => void;
    let rejectSub!: (error: Error) => void;
    const promise = new Promise<ImageLoadResult>((resolve, reject) => {
      resolveSub = resolve;
      rejectSub = reject;
    });
    const sub: Subscriber = {
      priority: options.priority ?? 'normal',
      retries: options.retries ?? 0,
      retryDelayMs: options.retryDelayMs ?? 500,
      retryNotFound: options.retryNotFound ?? false,
      settled: false,
      released: false,
      resolve: resolveSub,
      reject: rejectSub,
    };
    entry.subscribers.add(sub);
    syncEntryOptions(entry);
    const target = entry;
    if (target.state === 'done' && target.objectUrl) {
      // 已加载：同一 URL 的其他订阅者直接共享 ObjectURL（不重复请求）。
      const loadedUrl = target.objectUrl;
      queueMicrotask(() => {
        if (sub.released || sub.settled) return;
        sub.settled = true;
        sub.resolve({ status: 'loaded', url: loadedUrl });
      });
    }
    pump();
    return {
      url,
      promise,
      setPriority(priority) {
        if (sub.released || sub.settled || sub.priority === priority) return;
        sub.priority = priority;
        syncEntryOptions(target);
        if (target.state === 'queued') pump();
      },
      wakeNotFound() {
        if (!sub.released && target.state === 'waiting-not-found') requeue(target);
      },
      release: () => releaseSubscriber(target, sub),
    };
  }

  function isReady(url: string): boolean {
    return entries.get(url)?.state === 'done';
  }

  /** 只借用同一完整 URL 尚未释放的图片。未命中时不排队、不发请求。 */
  function acquireReady(url: string) {
    const entry = entries.get(url);
    if (!entry?.objectUrl || !entry.subscribers.size) return null;
    return { src: entry.objectUrl, release: acquire(url).release };
  }

  return { acquire, isReady, acquireReady };
}

export type ImageLoader = ReturnType<typeof createImageLoader>;

/** 应用共享实例：网格缩略图、预览原图/邻页缩略图等共用一份并发与队列。 */
export const imageLoader: ImageLoader = createImageLoader();
