import type { ItemPatch } from '@/shared/api/endpoints';
import type { Item, MetadataSuggestion } from '@/shared/types';

export function suggestionPatch(
  item: Pick<Item, 'tags' | 'categories' | 'name' | 'annotation'>,
  suggestion: MetadataSuggestion,
  fields: Record<keyof MetadataSuggestion, boolean>,
) {
  const change: ItemPatch = {};
  const description = suggestion.description.trim();
  if (fields.description && description && !('\n' + (item.annotation ?? '') + '\n').includes('\n' + description + '\n')) {
    change.annotation = item.annotation ? item.annotation + '\n' + description : description;
  }
  if (fields.tags) {
    const tags = [...new Set([...item.tags, ...suggestion.tags.map((tag) => tag.trim()).filter(Boolean)])];
    if (tags.length > item.tags.length) change.tags = tags;
  }
  const category = suggestion.category.trim();
  if (fields.category && category && !item.categories.includes(category)) change.categories = [...item.categories, category];
  const name = suggestion.name.trim();
  if (fields.name && name && name !== item.name) change.name = name;
  return change;
}
