import type { OfficialQuery } from './official.ts';

/**
 * 免费搜索源的查询词扩展：同一个事实点换 2–3 种同义写法再试。
 * 不同站点用词不同（“开放时间”vs“营业时间”、“门票”vs“票价”），
 * 只用一种写法会漏掉换用同义词的页面。付费源（博查等）不使用，
 * 仍然只发一条最优查询，节省额度。
 */
export function freeQueryVariants(built: OfficialQuery, currentYear?: number): string[] {
  const variants: string[] = [];
  const seen = new Set<string>([built.query, built.webQuery, built.fallbackQuery ?? '']);
  const push = (value: string | undefined) => {
    const text = value?.trim();
    if (text && !seen.has(text)) {
      seen.add(text);
      variants.push(text);
    }
  };

  const synonyms: Array<[string, string]> = [
    ['开放时间', '营业时间'],
    ['门票', '票价'],
    ['预约', '预订'],
  ];
  const swapped = (text: string): string => {
    let result = text;
    for (const [from, to] of synonyms) {
      result = result.split(from).join(to);
    }
    return result;
  };

  push(swapped(built.webQuery));
  if (built.fallbackQuery) push(swapped(built.fallbackQuery));
  // 没写年份的查询补当前年份：旧文常不带年份，最新通知才带
  if (currentYear !== undefined && !/20\d{2}/.test(built.webQuery)) {
    push(`${built.webQuery} ${currentYear}`.trim());
  }
  return variants.slice(0, 3);
}
