import path from 'node:path';
import sharp from 'sharp';

// ONNX Runtime 通过原生文件接口打开权重，发布包中的路径必须指向实际文件。
export async function openReader() {
  const { default: Ocr } = await import('@gutenye/ocr-node');
  const assets = path.join(path.dirname(require.resolve('@gutenye/ocr-models/node')).replace(/\.asar([\\/])/u, '.asar.unpacked$1'), 'assets');
  const reader = await Ocr.create({
    models: {
      detectionPath: path.join(assets, 'ch_PP-OCRv4_det_infer.onnx'),
      recognitionPath: path.join(assets, 'ch_PP-OCRv4_rec_infer.onnx'),
      dictionaryPath: path.join(assets, 'ppocr_keys_v1.txt'),
    },
    onnxOptions: { executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1 },
  });
  return async (bytes: Buffer) => {
    const {
      data,
      info: { width, height },
    } = await sharp(bytes).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (width < 32 || height < 32) return '';
    const { texts }: { texts: { text: string; mean: number }[] } = await reader.detect({ data, width, height });
    return texts
      .filter((line) => line.mean >= 0.65)
      .map((line) => line.text.trim())
      .join('\n')
      .slice(0, 16384);
  };
}

// 仅分析较大的图。沿长边取两到三个有重叠的方形区域，避免把长图里的局部主体挤成一条。
export function windows(width: number, height: number) {
  const long = Math.max(width, height);
  if (long < 600 || Math.min(width, height) < 128) return [];
  const side = Math.min(Math.min(width, height), Math.round(long * 0.72));
  const count = long > side * 1.75 ? 3 : 2;
  return Array.from({ length: count }, (_, i) => {
    const offset = Math.round(((long - side) * i) / (count - 1));
    return {
      width: side,
      height: side,
      left: width >= height ? offset : Math.floor((width - side) / 2),
      top: height > width ? offset : Math.floor((height - side) / 2),
    };
  });
}

export async function regionVectors(bytes: Buffer, encode: (bytes: Uint8Array) => Promise<Float32Array>) {
  const { width, height } = await sharp(bytes).metadata();
  const results: Buffer[] = [];
  for (const area of windows(width, height)) {
    const crop = await sharp(bytes).extract(area).png().toBuffer();
    const v = await encode(crop);
    results.push(Buffer.from(v.buffer, v.byteOffset, v.byteLength));
  }
  return Buffer.concat(results);
}
