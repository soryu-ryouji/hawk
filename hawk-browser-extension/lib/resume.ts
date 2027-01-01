import { downloadBlob, stageProgress, type OnProgress } from './download-progress.ts';

export type Checkpoint = {
  url: string;
  loaded: number;
  total?: number;
  validator?: string;
  type: string;
  complete?: boolean;
};

export type DownloadCache = {
  checkpoint?: Checkpoint;
  reset(): Promise<void>;
  append(chunk: Blob, checkpoint: Checkpoint): Promise<void>;
  file(): Promise<Blob | null>;
};

export type DownloadOptions = { signal: AbortSignal; cache: DownloadCache };
type FileOptions = Partial<DownloadOptions> & { onProgress?: OnProgress; redirect?: RequestRedirect; limit?: number; idleMs?: number };

export class RetryableError extends Error {}

export class HttpError extends Error {
  readonly status: number;

  constructor(label: string, status: number) {
    super(label + '（HTTP ' + status + '）');
    this.status = status;
  }
}

export function isRetryable(error: unknown) {
  if (error instanceof HttpError) return [408, 429, 500, 502, 503, 504].includes(error.status);
  return error instanceof RetryableError || (error instanceof Error && ['TimeoutError', 'NetworkError'].includes(error.name));
}

export function withTimeout(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// 只在网络操作处将 fetch 的异常标记为可重试，避免把格式错误或缓存写入失败当作断网。
async function network<T>(operation: Promise<T>, signal?: AbortSignal) {
  try {
    return await operation;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SyntaxError || (error instanceof Error && error.name === 'AbortError')) throw error;
    throw new RetryableError('下载连接中断', { cause: error });
  }
}

export async function fetchMetadata(url: string, credentials: RequestCredentials, signal: AbortSignal, label: string) {
  signal.throwIfAborted();
  const response = await network(fetch(url, { credentials, redirect: 'error', signal }), signal);
  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError(label, response.status);
  }
  const data: unknown = await network(response.json(), signal).catch((error) => {
    if (error instanceof SyntaxError) throw new Error(label);
    throw error;
  });
  signal.throwIfAborted();
  return data;
}

const strongTag = /^"[\x21\x23-\x7e\x80-\xff]*"$/;

function httpDate(value: string) {
  const date = new Date(value);
  return date.toUTCString() === value ? date.getTime() : NaN;
}

// RFC 9110 §13.1.5。弱 ETag 不能用于 If-Range。无 ETag 时给两端时钟留足余量。
function validator(headers: Headers) {
  const tag = headers.get('ETag');
  if (tag !== null) return strongTag.test(tag) ? tag : undefined;
  const modified = headers.get('Last-Modified');
  const date = headers.get('Date');
  if (modified && date && httpDate(date) - httpDate(modified) >= 60_000) return modified;
}

function encoded(headers: Headers) {
  const value = headers.get('Content-Encoding')?.toLowerCase();
  return !!value && value !== 'identity';
}

function lengthOf(headers: Headers) {
  const value = headers.get('Content-Length');
  if (value === null || encoded(headers)) return;
  const size = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(size) ? size : NaN;
}

// 仅拼接同一资源从落盘偏移一直到文件尾的单段响应。不能用压缩流的偏移拼接解压后的字节。
function resumedTotal(response: Response, previous: Checkpoint) {
  const { headers } = response;
  if (!previous.validator || response.redirected || encoded(headers)) return;
  if (headers.get(previous.validator.startsWith('"') ? 'ETag' : 'Last-Modified') !== previous.validator) return;
  const type = headers.get('Content-Type')?.toLowerCase();
  if (type && (type.startsWith('multipart/') || (previous.type && type !== previous.type))) return;
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(headers.get('Content-Range') ?? '');
  if (!range) return;
  const total = Number(range[3]);
  if (!Number.isSafeInteger(total) || total <= previous.loaded || (previous.total !== undefined && total !== previous.total)) return;
  if (Number(range[1]) !== previous.loaded || Number(range[2]) !== total - 1) return;
  const length = lengthOf(headers);
  if (length === undefined || length === total - previous.loaded) return total;
}

const chunkSize = 4 * 1024 ** 2;

async function readIntoCache(
  body: ReadableStream<Uint8Array<ArrayBuffer>>, point: Checkpoint, options: FileOptions & DownloadOptions,
  receive: <T>(operation: Promise<T>) => Promise<T>,
) {
  const { cache, signal, onProgress, limit } = options;
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let loaded = point.loaded;
  let parts: BlobPart[] = [];
  let buffered = 0;
  async function flush(complete: boolean) {
    const blob = new Blob(parts);
    parts = [];
    buffered = 0;
    await cache.append(blob, { ...point, loaded, complete });
  }
  const report = stageProgress('download', onProgress, point.total, loaded);
  // 收包突然停住时，也让最后一次被限频的进度及时显示。
  const refresh = setInterval(() => report(loaded), 250);
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await receive(reader.read());
      signal.throwIfAborted();
      if (done) break;
      if (limit !== undefined && loaded + value.length > limit) throw new Error('Pixiv 动图帧包超过 64 MiB');
      if (point.total !== undefined && loaded + value.length > point.total) throw new Error('下载长度超出服务器声明');
      // 保留最后一块到 EOF，只有正常结束并校验过长度才能把断点标记为完成。
      let offset = 0;
      while (offset < value.length) {
        if (buffered === chunkSize) await flush(false);
        signal.throwIfAborted();
        const count = Math.min(chunkSize - buffered, value.length - offset);
        parts.push(value.subarray(offset, offset + count));
        offset += count;
        loaded += count;
        buffered += count;
      }
      report(loaded);
    }
    if (!buffered || (point.total !== undefined && point.total !== loaded)) throw new RetryableError('下载未完成');
    await flush(true);
    report(loaded, true);
  } catch (error) {
    cancel();
    if (buffered && (signal.aborted || isRetryable(error))) await flush(false);
    throw error;
  } finally {
    clearInterval(refresh);
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export async function downloadFile(url: string, label: string, options: FileOptions) {
  const { cache, onProgress, redirect = 'error', limit, idleMs } = options;
  const idle = idleMs ? new AbortController() : undefined;
  const signal = idle && options.signal ? AbortSignal.any([idle.signal, options.signal]) : options.signal ?? idle?.signal ?? new AbortController().signal;
  // 只限制等待响应头或下一块数据的时间。缓存落盘以及整个视频传输均不设总时长。
  async function receive<T>(operation: Promise<T>) {
    const timer = idle && setTimeout(() => idle.abort(new DOMException('下载连接超时', 'TimeoutError')), idleMs);
    try {
      return await network(operation, signal);
    } finally {
      clearTimeout(timer);
    }
  }
  signal?.throwIfAborted();
  const previous = cache?.checkpoint?.url === url ? cache.checkpoint : undefined;
  if (cache && previous?.complete) {
    const file = await cache.file();
    signal?.throwIfAborted();
    if (file && file.size === previous.loaded && file.size > 0 && (previous.total === undefined || previous.total === file.size)) {
      onProgress?.({ stage: 'download', loaded: file.size, total: file.size });
      return file;
    }
    await cache.reset();
  }

  const resume = previous && !previous.complete && previous.loaded > 0 && Number.isSafeInteger(previous.loaded)
    && (previous.total === undefined || previous.total > previous.loaded) && previous.validator
    && (strongTag.test(previous.validator) || Number.isFinite(httpDate(previous.validator)));
  const request = (headers?: HeadersInit) => {
    signal?.throwIfAborted();
    return receive(fetch(url, { credentials: 'omit', redirect, headers, signal }));
  };
  let response = await request(resume && previous.validator ? { Range: 'bytes=' + previous.loaded + '-', 'If-Range': previous.validator } : undefined);
  const resumed = resume && response.status === 206 ? resumedTotal(response, previous) : undefined;
  if (resume && (response.status === 416 || (response.status === 206 && resumed === undefined))) {
    await response.body?.cancel();
    response = await request();
  }
  if (resumed === undefined && response.status !== 200) {
    await response.body?.cancel();
    throw new HttpError(label, response.status);
  }
  const { headers } = response;
  const total = resumed ?? lengthOf(headers);
  if (limit !== undefined && (Number(headers.get('Content-Length')) > limit || (total !== undefined && total > limit))) {
    await response.body?.cancel();
    throw new Error('Pixiv 动图帧包超过 64 MiB');
  }
  if (resumed === undefined && headers.has('Content-Range')) {
    await response.body?.cancel();
    throw new Error(label + '：未请求分段，却收到了范围响应');
  }
  // 直读沿用浏览器对传输的校验，第三方站点的长度仅作进度提示；断点必须严格核对偏移和总长。
  if (!cache) return downloadBlob(response, onProgress);
  if (!response.body || Number.isNaN(total)) {
    await response.body?.cancel();
    throw new Error('下载响应内容或长度无效');
  }
  // 不支持断点或资源已变化时，直接使用服务器返回的完整 200 响应。
  if (resumed === undefined && cache.checkpoint) await cache.reset();
  const ranges = headers.get('Accept-Ranges')?.toLowerCase();
  const supportsRange = !response.redirected && !encoded(headers) && (!ranges || ranges === 'bytes');
  const point: Checkpoint = previous && resumed !== undefined ? { ...previous, total } : {
    url, loaded: 0, total, type: headers.get('Content-Type')?.toLowerCase() ?? '',
    validator: supportsRange ? validator(headers) : undefined,
  };
  await readIntoCache(response.body, point, { cache, signal, onProgress, limit }, receive);
  signal.throwIfAborted();
  const file = await cache.file();
  signal.throwIfAborted();
  if (!file || file.size !== cache.checkpoint?.loaded) {
    await cache.reset();
    throw new RetryableError('本地下载缓存不完整');
  }
  return file;
}
