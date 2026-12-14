/// <reference path="./hawk.d.ts" />
// @ts-check
// 示例插件。复制文件、修改 id 和 run，即可在运行中的 Hawk 里安装。
hawk.define({
  id: 'studio.orientation',
  name: '画幅助手',
  version: '0.1.0',
  description: '按实际像素给选中图片加上横图、竖图或方图标签。也可以只统计最近 50 张图片的画幅。',
  commands: [
    {
      id: 'tag',
      title: '按画幅加标签',
      scope: 'selection',
      async run({ ids }) {
        const items = await hawk.search({ ids, limit: 50 });
        const groups = new Map();
        for (const item of items) {
          const tag = classifyAspect(item);
          if (!tag || item.tags.includes(tag)) continue;
          if (!groups.has(tag)) groups.set(tag, new Set());
          groups.get(tag).add(item.id);
        }
        let total = 0;
        for (const [tag, group] of groups) {
          const result = await hawk.organize({ ids: [...group], add_tags: [tag] });
          total += result.updated;
        }
        return total ? '已标记 ' + total + ' 张图片' : '没有需要标记的图片';
      },
    },
    {
      id: 'summary',
      title: '统计最近图片的画幅',
      scope: 'library',
      async run() {
        const items = await hawk.search({ limit: 50 });
        const tags = items.map(classifyAspect);
        return ['横图', '竖图', '方图'].map((tag) => tag + ' ' + tags.filter((t) => t === tag).length).join(' · ');
      },
    },
  ],
});

/** @param {HawkItem} item */
function classifyAspect({ width, height }) {
  if (!width || !height) return null;
  return width === height ? '方图' : width > height ? '横图' : '竖图';
}
