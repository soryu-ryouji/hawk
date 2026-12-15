/** Hawk 插件开发提示。在脚本首行引用此文件即可，无需 npm 或构建工具。 */
interface HawkItem {
  id: string;
  name: string;
  ext: string;
  width: number;
  height: number;
  tags: string[];
  categories: string[];
  star: number;
}
interface HawkSuggestion {
  description?: string;
  tags?: string[];
  category?: string;
  name?: string;
}
type HawkCommand = { id: string; title: string } & (
  | { scope: 'selection' | 'library' | 'search'; run(context: { ids: string[]; input: string }): unknown | Promise<unknown> }
  | { scope: 'suggest'; run(context: { ids: [string] }): HawkSuggestion | Promise<HawkSuggestion> }
);
declare const hawk: {
  define(plugin: { id: string; name: string; version: string; description: string; commands: HawkCommand[] }): void;
  search(filter?: {
    ids?: string[];
    keywords?: string[];
    tags?: string[];
    categories?: string[];
    folders?: string[];
    ext?: string;
    without_tags?: boolean;
    without_categories?: boolean;
    offset?: number;
    limit?: number;
  }): Promise<HawkItem[]>;
  /** 本地 AI 索引就绪或连接远程库时提供 */
  visual_search?(query: ({ text: string } | { id: string }) & { limit?: number }): Promise<HawkItem[]>;
  /** 512 像素 WebP 的 Base64 字符串 */
  thumbnail(query: { id: string }): Promise<string>;
  /** 保留原备注和标签，追加新描述 */
  annotate(patch: { id: string; append_annotation: string; add_tags?: string[]; add_categories?: string[] }): Promise<{ id: string }>;
  organize(patch: {
    ids: string[];
    add_tags?: string[];
    add_categories?: string[];
    remove_tags?: string[];
    remove_categories?: string[];
    star?: number;
  }): Promise<{ updated: number; missing_ids: string[]; conflicts: string[] }>;
};
