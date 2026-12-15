import { z } from 'zod';
import { createHash } from 'node:crypto';
import { baseThresholds } from './relevance';

const artifact = z.strictObject({ bytes: z.int().positive().max(2_000_000_000), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const component = '[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}';
// 只描述模型数据，不从清单加载 JS、任意 URL 或本地路径。
const schema = z.strictObject({
  format: z.literal('siglip2-onnx'),
  name: z.string().trim().min(1).max(60),
  repository: z.string().regex(new RegExp('^' + component + '/' + component + '$')),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  size: z.int().min(128).max(768).multipleOf(16),
  vision: artifact,
  text: artifact,
  thresholds: z.strictObject({ text: z.number().min(0).max(1), image: z.number().min(0).max(1) }),
});
export type Model = z.infer<typeof schema>;

function preset(name: string, repository: string, revision: string, size: number, vision: Model['vision'], text: Model['text']): Model {
  return schema.parse({ name, format: 'siglip2-onnx', repository: 'onnx-community/' + repository, revision, size, vision, text, thresholds: baseThresholds });
}
export const presets = [
  preset(
    'SigLIP 2 Base · 224',
    'siglip2-base-patch16-224-ONNX',
    'dedd1e35000301332db9d8d769b3c0f9d5af72ad',
    224,
    { bytes: 94553333, sha256: '5f2b401c1a4fc095702a5d45348e17ad46c4f87064085365b43c6e8eaa5c0070' },
    { bytes: 283438275, sha256: '3a0603d3a00c05a80a6ded4743c16aaac7b1e62cdcc7e362e7ce418659b96400' },
  ),
  preset(
    'SigLIP 2 Base · 384',
    'siglip2-base-patch16-384-ONNX',
    '99f5d40afb5331b81eecee4bb02c360fbb9cdf8a',
    384,
    { bytes: 95720693, sha256: '9f354d80bbb46b319f46f9e9d0e24ae523e3eb5921aac3d34979d74dbd0db6cd' },
    { bytes: 283438275, sha256: '30a94b43b9ddc39c04ab67f80cba4b808262682b2fa1a2a8b924bf1e7bd84c61' },
  ),
  preset(
    'SigLIP 2 Large · 384',
    'siglip2-large-patch16-384-ONNX',
    '257daa8df5100fdd0add12f4c2187aebf0beb409',
    384,
    { bytes: 320929538, sha256: '563a51bb7d04797e669d705176a2275c68ea0d2a08faf8bd08e24601e02b9df3' },
    { bytes: 568343664, sha256: 'd01fa21e4b9ab51cf7cdad55d42def718895efefee3e503e274bf2445fd3b4cc' },
  ),
];
export function parseModel(input: unknown) {
  if (typeof input === 'string' && input.length <= 16384) {
    try {
      return schema.parse(JSON.parse(input));
    } catch {
      /* 统一提示清单格式 */
    }
  }
  throw new Error('模型清单无效，请检查仓库、版本、输入尺寸和模型校验值');
}
export function modelId(model: Model) {
  return createHash('sha256').update([model.format, model.size, model.vision.sha256, model.text.sha256].join('/')).digest('hex');
}
export function modelFolder(model: Model) {
  return modelId(model) === modelId(presets[0]) ? 'siglip2-' + presets[0].revision.slice(0, 8) : 'siglip2-' + modelId(model);
}
export function catalog(sources: unknown) {
  const models = [...presets];
  if (Array.isArray(sources))
    for (const source of sources) {
      const parsed = schema.safeParse(source);
      if (parsed.success && !models.some((m) => modelId(m) === modelId(parsed.data))) models.push(parsed.data);
    }
  return models;
}
