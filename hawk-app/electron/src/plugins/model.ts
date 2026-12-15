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
const base = (model: Pick<Model, 'repository' | 'revision'>) => 'https://huggingface.co/' + model.repository + '/resolve/' + model.revision + '/';
export async function prepareModel(model: Model, signal: AbortSignal, progress: (fraction: number) => void) {
  const dir = modelDir(model);
  const files = [
    ...tokenizerFiles,
    ['onnx/vision_model_quantized.onnx', model.vision.bytes, model.vision.sha256],
    ['onnx/text_model_quantized.onnx', model.text.bytes, model.text.sha256],
  ] as const;
  return prepareFiles(dir, files, (name) => base(name.startsWith('onnx/') ? model : presets[0]) + name, signal, progress);
}

export async function prepareTextModel(signal: AbortSignal, progress: (fraction: number) => void) {
  const model = { repository: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2', revision: '2c4055b12046f11709e9df2c122e59ffbdc2f900' };
  const dir = path.join(CONFIG_DIR, 'ai', 'minilm-' + model.revision.slice(0, 8));
  await prepareFiles(
    dir,
    [
      ['tokenizer_config.json', 496, '3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2'],
      ['tokenizer.json', 17082913, 'b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441'],
      ['onnx/model_quantized.onnx', 118308126, '66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc'],
    ],
    (name) => base(model) + name,
    signal,
    progress,
  );
  return dir;
}
async function prepareFiles(
  dir: string,
  files: readonly (readonly [string, number, string])[],
  resolve: (name: string) => string,
  signal: AbortSignal,
  progress: (fraction: number) => void,
) {
  await mkdir(dir, { recursive: true });
  let finished = 0;
  const total = files.reduce((n, [, size]) => n + size, 0);
  for (const [name, size, hash] of files) {
    signal.throwIfAborted();
    const file = path.join(dir, path.basename(name));
    const url = resolve(name);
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
