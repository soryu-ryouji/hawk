import { applyPalette, frameDelay, GIFEncoder, quantize } from '@techsquidtv/gifenc';
import { unzipSync } from 'fflate';
import { downloadBlob, stageProgress, type OnProgress } from './download-progress.ts';
import { artworkSite } from './originals.ts';

type Frame = { file: string; delay: number };
const archiveLimit = 64 * 1024 * 1024;
const gifLimit = 128 * 1024 * 1024;

async function readFrames(id: string, pageUrl?: string, onProgress?: OnProgress) {
  if (!/^\d+$/.test(id)) throw new Error('无效的 Pixiv 作品编号');
  const onPixiv = pageUrl && artworkSite(URL.parse(pageUrl)?.hostname ?? '') === 'pixiv';
  const response = await fetch(`https://www.pixiv.net/ajax/illust/${id}/ugoira_meta`, {
    credentials: onPixiv ? 'include' : 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  const result = response.ok && await response.json().catch(() => null) as {
    error?: boolean;
    body?: { originalSrc?: string; frames?: Frame[] };
  } | null;
  if (!result || result.error || !result.body) throw new Error('无法读取 Pixiv 动图，请确认登录状态和作品权限');
  const { originalSrc, frames } = result.body;
  const url = typeof originalSrc === 'string' && URL.parse(originalSrc);
  if (!url || url.username || url.password || !/^https:\/\/i(?:-cf|-f)?\.pximg\.net$/.test(url.origin) ||
    url.pathname.match(/^\/img-zip-ugoira\/img\/(?:\d+\/)+(\d+)_ugoira\d+x\d+\.zip$/)?.[1] !== id) {
    throw new Error('未找到该作品的 Pixiv 动图原始帧包');
  }
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > 1000 || frames.some((frame) =>
    !/^\d+\.(?:jpe?g|png|webp|gif)$/i.test(frame?.file) || !Number.isFinite(frame.delay) || frame.delay <= 0 || frame.delay > 655350)) {
    throw new Error('Pixiv 动图帧列表或时长无效');
  }
  const archive = await fetch(url.href, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(120_000) });
  if (archive.status !== 200) throw new Error(`Pixiv 动图下载失败（HTTP ${archive.status}）`);
  if (Number(archive.headers.get('Content-Length')) > archiveLimit) {
    await archive.body?.cancel();
    throw new Error('Pixiv 动图帧包超过 64 MiB');
  }
  const blob = await downloadBlob(archive, onProgress);
  if (blob.size > archiveLimit) throw new Error('Pixiv 动图帧包超过 64 MiB');
  const names = new Set(frames.map((frame) => frame.file));
  let size = 0;
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()), {
    // 只展开元数据指定的图片，在解压器分配缓冲前限制总大小。
    filter(entry) {
      if (!names.delete(entry.name)) return false;
      size += Math.max(entry.size, entry.originalSize);
      if (size > archiveLimit) throw new Error('Pixiv 动图帧包解压后超过 64 MiB');
      return true;
    },
  });
  if (names.size) throw new Error('Pixiv 动图帧包不完整');
  return { frames, files };
}

/** 按站点指定的播放顺序逐帧解码，避免同时持有整部动画的位图。 */
export async function downloadUgoira(id: string, pageUrl?: string, onProgress?: OnProgress): Promise<Blob> {
  const { frames, files } = await readFrames(id, pageUrl, onProgress);
  const report = stageProgress('convert', onProgress, frames.length);
  const gif = GIFEncoder();
  let context: OffscreenCanvasRenderingContext2D | null = null;
  let elapsed = 0;
  for (const [index, { file, delay }] of frames.entries()) {
    const bitmap = await createImageBitmap(new Blob([files[file]!]));
    const { width, height } = bitmap;
    try {
      if (width * height > 8_388_608) throw new Error('Pixiv 动图分辨率过大');
      context ??= new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('浏览器无法创建动图画布');
      if (context.canvas.width !== width || context.canvas.height !== height) throw new Error('Pixiv 动图帧尺寸不一致');
      context.globalCompositeOperation = 'copy';
      context.drawImage(bitmap, 0, 0);
    } finally {
      bitmap.close();
    }
    const { data } = context.getImageData(0, 0, width, height);
    const format = /\.jpe?g$/i.test(file) ? 'rgb444' : 'rgba4444';
    const palette = quantize(data, 256, { format, oneBitAlpha: true });
    const transparentIndex = palette.findIndex((color) => color[3] === 0);
    gif.writeFrame(applyPalette(data, palette, format), width, height, {
      palette,
      // GIF 以 10 ms 计时，按累计时间取整，避免逐帧舍入导致播放速度漂移。
      delay: Math.max(10, frameDelay(elapsed, elapsed + delay)),
      repeat: 0,
      dispose: 2,
      transparent: transparentIndex >= 0,
      transparentIndex: Math.max(0, transparentIndex),
    });
    elapsed += delay;
    if (gif.bytesView().length >= gifLimit) throw new Error('转换后的 GIF 超过 128 MiB');
    report(index + 1, index + 1 === frames.length);
  }
  gif.finish();
  return new Blob([gif.takeBytes()], { type: 'image/gif' });
}
