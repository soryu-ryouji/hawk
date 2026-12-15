import { z } from 'zod';
import type { VisionSettings } from '../ipc-contract';

export const defaults: VisionSettings = { endpoint: 'http://127.0.0.1:11434/v1', model: 'qwen3-vl:4b' };

export function endpoint(input: unknown) {
  const parsed = z.string().trim().max(1024).url().safeParse(input);
  if (!parsed.success) throw new Error('请填写完整的模型服务地址，含 /v1');
  const url = new URL(parsed.data);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || (local && url.protocol === 'http:')))
    throw new Error('仅支持本机 HTTP 或 HTTPS 地址，请将密钥单独填写');
  return url.href.replace(/\/+$/, '');
}
export function modelName(input: unknown) {
  const model = z.string().trim().min(1).max(160).safeParse(input);
  if (!model.success) throw new Error('请填写模型 ID');
  return model.data;
}

async function request(base: string, key: string, signal: AbortSignal, payload?: unknown) {
  const url = endpoint(base) + (payload ? '/chat/completions' : '/models');
  const response = await fetch(url, {
    method: payload ? 'POST' : 'GET',
    headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: 'error',
    signal,
  }).catch(() => {
    if (signal.aborted) throw new Error('模型请求已停止或超时');
    throw new Error('无法连接视觉模型，请检查服务地址及运行状态');
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new Error('视觉模型服务拒绝访问，请检查密钥');
    if (response.status === 404) throw new Error('请检查模型是否已下载及服务地址是否包含 /v1');
    throw new Error('模型服务请求失败（HTTP ' + response.status + '），请确认支持图片和结构化输出');
  }
  return response.json().catch(() => {
    throw new Error('模型服务未返回有效的 JSON');
  });
}

export async function listVisionModels(base: string, key: string) {
  const body = await request(base, key, AbortSignal.timeout(10000));
  const result = z.object({ data: z.array(z.object({ id: z.string() })) }).safeParse(body);
  if (!result.success) throw new Error('未能读取模型列表，请手动填写模型 ID');
  return [...new Set(result.data.data.map((m) => m.id).filter((id) => id && id.length <= 160))].sort().slice(0, 500);
}

const output = z.strictObject({
  description: z.string().max(200),
  tags: z.array(z.string().max(24)).max(6),
  category: z.string().max(32),
  name: z.string().max(48),
});
const prompt = 'What is shown in this image? Give a caption, keywords, category and a file name in Simplified Chinese. Only describe what is visible.';

export async function describe(settings: VisionSettings, key: string, bytes: Buffer, signal: AbortSignal) {
  const { default: sharp } = await import('sharp');
  const jpeg = await sharp(bytes, { limitInputPixels: 4096 * 4096 })
    .autoOrient()
    .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 90 })
    .toBuffer();
  const result = await request(settings.endpoint, key, signal, {
    model: modelName(settings.model),
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + jpeg.toString('base64') } },
          { type: 'text', text: prompt },
        ],
      },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'image_metadata', strict: true, schema: z.toJSONSchema(output) } },
    temperature: 0.2,
    stream: false,
    max_tokens: 600,
  });
  const content = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string() }) })).nonempty() }).safeParse(result);
  if (!content.success) throw new Error('模型未返回文字，请检查模型和服务地址');
  try {
    const value = output.parse(JSON.parse(content.data.choices[0].message.content));
    value.tags = [...new Set(value.tags.map((s) => s.trim()).filter(Boolean))];
    value.name = value.name
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/, '')
      .trim();
    return value;
  } catch {
    throw new Error('模型返回的整理建议格式有误，请使用支持结构化输出的视觉模型');
  }
}
