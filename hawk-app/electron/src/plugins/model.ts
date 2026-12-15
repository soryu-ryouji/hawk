import { net } from 'electron';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { download } from './download';
import { CONFIG_DIR } from '../paths';

import { modelFolder, presets, type Model } from './model-catalog';

export const modelDir = (model: Model) => path.join(CONFIG_DIR, 'ai', modelFolder(model));
const tokenizerFiles = [
  ['tokenizer_config.json', 47240, '7c3a247599e741bceba1a3fe0285aea88d1044dc1fad2caa1e48cdd9fd25f630'],
  ['tokenizer.json', 34363039, 'cb9140fae3ac5122c972d37adf83e1248471a38147ad76f8215c8872c6fd8322'],
] as const;
const base = (model: Model) => 'https://huggingface.co/' + model.repository + '/resolve/' + model.revision + '/';
export async function prepareModel(model: Model, signal: AbortSignal, progress: (fraction: number) => void) {
  const dir = modelDir(model);
  await mkdir(dir, { recursive: true });
  const files = [
    ...tokenizerFiles,
    ['onnx/vision_model_quantized.onnx', model.vision.bytes, model.vision.sha256],
    ['onnx/text_model_quantized.onnx', model.text.bytes, model.text.sha256],
  ] as const;
  let finished = 0;
  const total = files.reduce((n, [, size]) => n + size, 0);
  for (const [name, size, hash] of files) {
    signal.throwIfAborted();
    const file = path.join(dir, path.basename(name));
    const url = base(name.startsWith('onnx/') ? model : presets[0]) + name;
    await download(
      (url, options) => net.fetch(String(url), options),
      url,
      file,
      size,
      hash,
      signal,
      (bytes) => progress((finished + bytes) / total),
    );
    finished += size;
  }
}
