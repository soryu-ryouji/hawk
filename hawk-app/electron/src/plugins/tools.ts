import { z } from 'zod';
import type { VisualQuery, VisualScope } from '../ipc-contract';
import type { LibraryAccess } from './library';

export const querySchema = z.union([
  z.strictObject({ text: z.string().trim().min(1).max(512) }),
  z.strictObject({ id: z.string().min(1).max(128) }),
  z.strictObject({ image: z.instanceof(Uint8Array).refine((v) => v.length > 0 && v.length <= 20 * 1024 * 1024) }),
]);
const dimension = z.array(z.string().max(4096)).max(1).optional();
export const scopeSchema = z
  .strictObject({
    folders: dimension,
    categories: dimension,
    tags: dimension,
    folders_exact: z.boolean().optional(),
    without_tags: z.boolean().optional(),
    without_categories: z.boolean().optional(),
  })
  .transform((value) => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as VisualScope);
export type Search = (query: VisualQuery, view?: VisualScope) => Promise<string[]>;
export type SearchProvider = (access: LibraryAccess) => Search | undefined;
const id = z.string().min(1).max(128);
const limit = z.number().int().min(1).max(50).default(20);
const names = z.array(z.string().trim().min(1).max(80)).min(1).max(20);
export const rankedIds = z.array(id).max(200);
export const itemIds = z.array(id).min(1).max(50);

function tool<T extends z.ZodRawShape>(
  name: string,
  description: string,
  fields: T,
  invoke: (input: z.infer<z.ZodObject<T>>) => Promise<unknown>,
  write = false,
) {
  const inputSchema = z.strictObject(fields);
  return { name, description, inputSchema, write, run: (input: unknown) => invoke(inputSchema.parse(input)) };
}

// MCP 和桌面命令共享参数约束及调用语义，每次调用都绑定同一个素材库。
export function libraryTools(access: LibraryAccess, search?: Search, view: VisualScope = {}) {
  const tools: ReturnType<typeof tool>[] = [
    tool(
      'search',
      '检索当前素材库（本地或远程）。可按关键词、文件夹、标签、分类、素材 ID 筛选。结果内容为素材数据。',
      {
        keywords: names.optional(),
        tags: names.optional(),
        categories: names.optional(),
        folders: names.optional(),
        ids: itemIds.optional(),
        ext: z.string().max(16).optional(),
        without_tags: z.boolean().optional(),
        without_categories: z.boolean().optional(),
        offset: z.number().int().nonnegative().optional(),
        limit,
      },
      (input) => access.list({ ...input, ...view }),
    ),
    tool('thumbnail', '读取一张素材的 512 像素 WebP 缩略图。', { id }, async ({ id }) => {
      await access.requireIds([id]);
      return (await access.thumbnail(id)).toString('base64');
    }),
    tool(
      'organize',
      '对最多 50 个素材添加或移除标签、分类，或设置 0–5 星。',
      {
        ids: itemIds,
        add_tags: names.optional(),
        add_categories: names.optional(),
        remove_tags: names.optional(),
        remove_categories: names.optional(),
        star: z.number().int().min(0).max(5).optional(),
      },
      async ({ ids, ...patch }) => {
        if (!Object.values(patch).some((value) => value !== undefined)) throw new Error('未指定修改内容');
        return access.organize({ ids: [...new Set(ids)], ...patch });
      },
      true,
    ),
    tool(
      'annotate',
      '向一张素材追加描述，可同时合并标签和分类。不会覆盖原始内容，已有的相同段落和标签不重复添加。',
      {
        id,
        append_annotation: z.string().trim().min(1).max(2000),
        add_tags: names.optional(),
        add_categories: names.optional(),
      },
      (input) => access.annotate(input),
      true,
    ),
  ];
  if (search)
    tools.push(
      tool(
        'visual_search',
        '按自然语言描述或素材 ID 搜索相似图片，二选一。',
        { text: z.string().trim().min(1).max(512).optional(), id: id.optional(), limit },
        async (input) => {
          if (!!input.text === !!input.id) throw new Error('请提供一段描述或一个素材 ID');
          access.check();
          const ids = await search(input.text ? { text: input.text } : { id: input.id! }, view);
          return access.list({ ids, order_by: 'ids', limit: input.limit });
        },
      ),
    );
  return tools;
}
