import { Tokenizer } from '@huggingface/tokenizers';
import { InferenceSession, Tensor } from 'onnxruntime-node';
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { unit } from './vectors';
import { englishHint } from './relevance';

export async function loadEncoder(dir: string, size: number) {
  const json = (name: string) => JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
  const tokenizer = new Tokenizer(json('tokenizer.json'), json('tokenizer_config.json'));
  const create = (name: string) => InferenceSession.create(path.join(dir, name), { executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1 });
  const vision = await create('vision_model_quantized.onnx');
  const text = await create('text_model_quantized.onnx');
  if (
    !vision.inputNames.includes('pixel_values') ||
    !text.inputNames.includes('input_ids') ||
    ![vision, text].every((m) => m.outputNames.includes('pooler_output'))
  )
    throw new Error('模型输入或输出与 SigLIP 2 不匹配');
  const shape = vision.inputMetadata[0];
  if (shape.isTensor && shape.shape.slice(2).some((x) => typeof x === 'number' && x !== size)) throw new Error('模型分辨率与清单不符');
  const project = async (model: InferenceSession, feeds: Record<string, Tensor>) => {
    const { pooler_output } = await model.run(feeds, ['pooler_output']);
    return unit(pooler_output.data as Float32Array);
  };
  async function embedText(query: string) {
    const { ids } = tokenizer.encode(query.trim().toLowerCase());
    const tokens = new BigInt64Array(64);
    tokens.set(ids.slice(0, 64).map(BigInt));
    if (ids.length > 64) tokens[63] = 1n;
    return project(text, { input_ids: new Tensor('int64', tokens, [1, 64]) });
  }
  return {
    async image(bytes: Uint8Array) {
      const rgb = await sharp(bytes, { limitInputPixels: 64000000 })
        .autoOrient()
        .resize(size, size, { fit: 'fill', kernel: 'linear' })
        .toColourspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer();
      const area = size * size;
      const pixels = new Float32Array(3 * area);
      for (let i = 0; i < area; i++) for (let c = 0; c < 3; c++) pixels[c * area + i] = rgb[3 * i + c] / 127.5 - 1;
      return project(vision, { pixel_values: new Tensor('float32', pixels, [1, 3, size, size]) });
    },
    async text(query: string) {
      const original = await embedText(query);
      const hint = englishHint(query);
      if (!hint) return original;
      const en = await embedText(hint);
      return unit(en.map((v, i) => v * 0.8 + original[i] * 0.2));
    },
  };
}
