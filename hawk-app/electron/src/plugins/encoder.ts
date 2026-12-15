import { Tokenizer } from '@huggingface/tokenizers';
import { InferenceSession, Tensor } from 'onnxruntime-node';
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { unit } from './vectors';
import { englishHint } from './relevance';

function loadTokenizer(dir: string) {
  const json = (name: string) => JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
  return new Tokenizer(json('tokenizer.json'), json('tokenizer_config.json'));
}
const create = (dir: string, name: string) =>
  InferenceSession.create(path.join(dir, name), { executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1 });

export async function loadSemanticEncoder(dir: string) {
  const tokenizer = loadTokenizer(dir);
  const model = await create(dir, 'model_quantized.onnx');
  return async (text: string) => {
    const { ids } = tokenizer.encode(text);
    if (ids.length > 128) ids.splice(127, ids.length - 128);
    const tensor = (data: BigInt64Array) => new Tensor('int64', data, [1, ids.length]);
    const { last_hidden_state } = await model.run({
      input_ids: tensor(BigInt64Array.from(ids, BigInt)),
      attention_mask: tensor(new BigInt64Array(ids.length).fill(1n)),
      token_type_ids: tensor(new BigInt64Array(ids.length)),
    });
    // 单条动态长度输入，无填充。平均池化后做 L2 归一化，常数分母可约去。
    const pooled = new Float32Array(384);
    const hidden = last_hidden_state.data as Float32Array;
    for (let i = 0; i < hidden.length; i++) pooled[i % pooled.length] += hidden[i];
    return unit(pooled);
  };
}

async function loadVision(dir: string, gpu: boolean) {
  const file = 'vision_model_quantized.onnx';
  if (!gpu) return create(dir, file);
  try {
    // DirectML 会话要求顺序执行，禁用内存模式。Node 绑定在同一 utility process 串行调用 run。
    return await InferenceSession.create(path.join(dir, file), {
      executionProviders: ['dml'],
      executionMode: 'sequential',
      enableMemPattern: false,
      intraOpNumThreads: 2,
      interOpNumThreads: 1,
    });
  } catch {
    throw new Error('DirectML 初始化失败，请检查显卡驱动或关闭 GPU 加速');
  }
}

export async function loadEncoder(dir: string, size: number, gpu: boolean) {
  const tokenizer = loadTokenizer(dir);
  const vision = await loadVision(dir, gpu);
  const text = await create(dir, 'text_model_quantized.onnx');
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
