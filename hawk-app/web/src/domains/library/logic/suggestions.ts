import type { ItemPatch } from '@/shared/api/endpoints';
import type { MetadataSuggestion } from '@/shared/types';

// 只发送被勾选的增量。库主机在写锁内合并，不用预览时的旧元数据覆盖后续编辑。
export function suggestionPatch(suggestion: MetadataSuggestion, fields: Record<keyof MetadataSuggestion, boolean>) {
  const change: ItemPatch = {};
  const description = suggestion.description.trim();
  if (fields.description && description) change.append_annotation = description;
  if (fields.tags) {
    const tags = [...new Set(suggestion.tags.map((tag) => tag.trim()).filter(Boolean))];
    if (tags.length) change.add_tags = tags;
  }
  const category = suggestion.category.trim();
  if (fields.category && category) change.add_categories = [category];
  const name = suggestion.name.trim();
  if (fields.name && name) change.name = name;
  return change;
}
