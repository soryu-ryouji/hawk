// 只在能覆盖完整短语时补充英文提示，避免丢掉人名、品牌、否定词等条件。
const visualTerms: Record<string, string> = {
  红: 'red',
  橙: 'orange',
  黄: 'yellow',
  绿: 'green',
  蓝: 'blue',
  紫: 'purple',
  粉: 'pink',
  黑: 'black',
  白: 'white',
  灰: 'gray',
  金: 'gold',
  银: 'silver',
  棕: 'brown',
  青: 'cyan',
  米: 'beige',
  深: 'dark',
  浅: 'light',
  透明: 'transparent',
  彩色: 'colorful',
  黑白: 'black and white',
  圆形: 'circle',
  圆: 'circle',
  正方形: 'square',
  方形: 'square',
  矩形: 'rectangle',
  长方形: 'rectangle',
  三角形: 'triangle',
  五角星: 'star',
  星形: 'star',
  心形: 'heart',
  箭头: 'arrow',
  线条: 'lines',
  渐变: 'gradient',
  几何: 'geometric',
  背景: 'background',
  图片: 'image',
  照片: 'photo',
  摄影: 'photography',
  插画: 'illustration',
  手绘: 'hand drawn',
  素描: 'sketch',
  水彩: 'watercolor',
  油画: 'oil painting',
  复古: 'vintage',
  极简: 'minimalist',
  简约: 'minimalist',
  扁平: 'flat',
  可爱: 'cute',
  卡通: 'cartoon',
  动漫: 'anime',
  像素: 'pixel art',
  游戏: 'game',
  角色: 'character',
  人物: 'person',
  人像: 'portrait',
  头像: 'avatar',
  女孩: 'girl',
  男孩: 'boy',
  女人: 'woman',
  男人: 'man',
  设计: 'design',
  标志: 'logo',
  图标: 'icon',
  按钮: 'button',
  导航栏: 'navigation bar',
  界面: 'interface',
  网页: 'website',
  网站: 'website',
  截图: 'screenshot',
  手机: 'mobile',
  登录: 'login',
  注册: 'registration',
  设置: 'settings',
  首页: 'home page',
  页面: 'page',
  海报: 'poster',
  字体: 'typography',
  封面: 'cover',
  名片: 'business card',
  包装: 'packaging',
  产品: 'product',
  建筑: 'architecture',
  风景: 'landscape',
  天空: 'sky',
  大海: 'ocean',
  海边: 'seaside',
  沙滩: 'beach',
  森林: 'forest',
  树: 'tree',
  花: 'flower',
  云: 'cloud',
  草地: 'grass',
  雪山: 'snowy mountain',
  山: 'mountain',
  日落: 'sunset',
  夕阳: 'sunset',
  夜景: 'night scene',
  雨夜: 'rainy night',
  城市: 'city',
  街道: 'street',
  汽车: 'car',
  飞机: 'airplane',
  猫咪: 'cat',
  猫: 'cat',
  狗狗: 'dog',
  狗: 'dog',
  鸟: 'bird',
  咖啡: 'coffee',
  美食: 'food',
};
const keys = Object.keys(visualTerms).sort((a, b) => b.length - a.length);
export function englishHint(query: string) {
  let rest = query.toLowerCase().trim();
  if (!/\p{Script=Han}/u.test(rest) || rest.length > 48) return;
  const parts: string[] = [];
  while (rest) {
    const key = keys.find((k) => rest.startsWith(k));
    const word = key ?? rest.match(/^[a-z0-9]+/)?.[0];
    if (!word) return;
    parts.push(visualTerms[word] ?? word);
    rest = rest.slice(word.length).replace(/^(?:色|的|风格|[\s,，])+/, '');
  }
  return 'a ' + parts.join(' ');
}

const normalize = (s: string) => s.normalize('NFKC').toLowerCase();
const words = new Intl.Segmenter('zh', { granularity: 'word' });
export function textMatcher(query: string) {
  const text = normalize(query).trim();
  const terms = [...new Set([...words.segment(text)].filter((x) => x.isWordLike && x.segment.length > 1).map((x) => x.segment))].slice(0, 16);
  return (value: string) => {
    if (!value || !text) return 0;
    const content = normalize(value);
    if (content.includes(text)) return 1;
    if (terms.length < 2) return 0;
    const hits = terms.reduce((n, w) => n + Number(content.includes(w)), 0);
    return hits === terms.length ? 0.9 : (0.75 * hits) / terms.length;
  };
}

export interface Candidate {
  id: string;
  visual: number;
  match: number;
  semantic?: number;
}
export interface Thresholds {
  text: number;
  image: number;
}
export const baseThresholds: Thresholds = { text: 0.09, image: 0.42 };

// 整库得分的中位数近似这次查询的背景相似度。底线用于拒绝全库弱命中，
// 根据最佳命中与背景的距离收窄范围。文字证据独立参与召回，避免视觉模型盖过文字。
export function rerank(rows: Candidate[], kind: 'text' | 'image', thresholds: Thresholds) {
  if (!rows.length) return [];
  const text = kind === 'text';
  const scores = rows
    .filter((x) => x.visual > -1)
    .map((x) => x.visual)
    .sort((a, b) => b - a);
  const peak = scores[0] ?? 0;
  const median = scores[Math.floor(scores.length / 2)] ?? 0;
  const gap = Math.max(text ? 0.014 : 0.07, Math.min(text ? 0.055 : 0.22, (peak - median) * 0.85));
  const floor = Math.max(thresholds[kind], peak - gap);
  const ranked: { id: string; score: number }[] = [];
  const bestMeaning = text ? rows.reduce((n, row) => Math.max(n, row.semantic ?? 0), 0) : 0;
  const meaningFloor = Math.max(0.62, bestMeaning - 0.18);
  for (const { id, visual, match, semantic = 0 } of rows) {
    const reliable = text && (match >= 0.5 || semantic >= meaningFloor);
    if (!reliable && visual < floor) continue;
    // 文字完整命中即使尚无向量也应能被检索，视觉得分用于同档排序。
    // 中等语义得分只作为视觉命中的补充。完整字面命中和跨语言同义短语可以独立召回。
    const meaning = Math.max(0, semantic - 0.48) * 0.56;
    const score = text ? Math.max(0, visual) + Math.max(meaning, match * 0.1 + (match >= 0.9 ? 0.26 : 0)) : visual;
    ranked.push({ id, score });
  }
  return ranked
    .sort((a, b) => b.score - a.score)
    .slice(0, 200)
    .map((x) => x.id);
}
