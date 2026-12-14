/// <reference path="./hawk.d.ts" />
// @ts-check
// 示例插件。复制文件、修改 id 和 run，即可在运行中的 Hawk 里安装。
hawk.define({
  id: 'studio.orientation',
  name: '画幅助手',
  version: '0.1.0',
  description: '给图片添加画幅标签，统计最近 50 张图片的画幅，或输入 16:9 等比例搜索最近 1000 张图片。',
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
      id: 'ratio',
      title: '按宽高比搜索',
      scope: 'search',
      async run({ input }) {
        const match = /^([\d.]+)\s*[:：x×/]\s*([\d.]+)$/i.exec(input.trim());
        const ratio = match && Number(match[1]) / Number(match[2]);
        if (!ratio || !Number.isFinite(ratio)) throw Error('请输入宽高比，例如 16:9');
        const matches = new Map();
        for (let offset = 0; offset < 1000; offset += 50) {
          const items = await hawk.search({ offset, limit: 50 });
          for (const item of items) {
            const distance = Math.abs(Math.log(item.width / item.height / ratio));
            if (distance < 0.05) matches.set(item.id, distance);
          }
          if (items.length < 50) break;
        }
        return [...matches]
          .sort((a, b) => a[1] - b[1])
          .slice(0, 200)
          .map(([id]) => id);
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
