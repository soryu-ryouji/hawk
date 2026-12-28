export type DownloadProgress = { stage: 'download' | 'convert'; loaded: number; total?: number };
export type OnProgress = (progress: DownloadProgress) => void;

// 每个阶段立即显示起点、首次进展和终点。其余更新限频，避免每个网络块都跨进程发消息。
export function stageProgress(stage: DownloadProgress['stage'], onProgress?: OnProgress, total?: number, initial = 0) {
  let previous = initial;
  let reportedAt = -Infinity;
  onProgress?.({ stage, loaded: initial, total });
  return (loaded: number, done = false) => {
    if (!onProgress) return;
    const mismatch = total !== undefined && (loaded > total || (done && loaded !== total));
    const now = performance.now();
    if (!mismatch && (loaded === previous || (!done && now - reportedAt < 180))) return;
    if (mismatch) total = undefined;
    previous = loaded;
    reportedAt = now;
    onProgress({ stage, loaded, total });
  };
}

export async function downloadBlob(response: Response, onProgress?: OnProgress) {
  if (!onProgress || !response.body) return response.blob();
  // Fetch 已解压响应体，压缩传输时 Content-Length 不能作为解压后字节数的分母。
  const encoding = response.headers.get('Content-Encoding')?.toLowerCase();
  const length = response.headers.get('Content-Length');
  const size = length && /^\d+$/.test(length) ? Number(length) : 0;
  const total = (!encoding || encoding === 'identity') && Number.isSafeInteger(size) && size > 0 ? size : undefined;
  const report = stageProgress('download', onProgress, total);
  let loaded = 0;
  // 单路流保留背压，视频交由浏览器的 Blob 存储接收，不复制或累积数据块。
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.byteLength;
      report(loaded);
      controller.enqueue(chunk);
    },
  }));
  const type = response.headers.get('Content-Type');
  const blob = await new Response(body, { headers: type ? { 'Content-Type': type } : undefined }).blob();
  report(blob.size, true);
  return blob;
}
