// A named quantity followed by a limit is narrower than a general price or product mention.
const RUN_TIME_ALLOWANCE =
  /(?:每(?:月|周|日|天|年)|免费额度)[^\d。！？；]{0,12}(?:包含|包括|含有|提供|赠送|享有|可用|最多|至多|不超过|上限为)\s*[\d,]+(?:\.\d+)?\s*(?:分钟|小时)[^。！？；]{0,35}(?:运行|执行|构建|计算)(?:时间|时长)/u;
const ENGLISH_TIME_ALLOWANCE =
  /\b(?:includes?\s+[\d,.]+\s*(?:minutes|hours)|[\d,.]+\s*(?:included\s+)?(?:minutes|hours)\s+(?:per|each)\s+(?:month|week|day|year))\b/i;

export function quantityLimitMetrics(text: string): string[] {
  const pattern = /([\p{Script=Han}]{2,24}?)(数量|人数|次数|名额|个数)\s*(?:上限\s*)?(?:不受限制|不限|无限制|无上限|没有上限|不设上限|最多|至多|不超过|不得超过|限制为|(?:为|是|[：:])\s*\d)/gu;
  const normalized = text.normalize('NFKC');
  const metrics = [...normalized.matchAll(pattern)].flatMap(match => {
    const noun = match[1]!.replace(/^.*(?:的|版本|免费版|付费版|团队版|企业版|支持|允许|每月|每天|每周)/, '');
    return noun.length >= 2 ? [noun + match[2]] : [];
  });
  if (RUN_TIME_ALLOWANCE.test(normalized)) metrics.push('运行时间');
  return metrics;
}

export function mentionsQuantityLimit(text: string, metric: string): boolean {
  if (quantityLimitMetrics(text).includes(metric)) return true;
  if (metric === '运行时间') return ENGLISH_TIME_ALLOWANCE.test(text.normalize('NFKC'));
  if (!metric.endsWith('数量')) return false;
  const noun = metric.slice(0, -2);
  const prefix = /(?:无限数量|不限数量|无限量)(?:的)?\s*/gu;
  const normalized = text.normalize('NFKC');
  return [...normalized.matchAll(prefix)].some(match => {
    const rest = normalized.slice(match.index + match[0].length);
    return rest.startsWith(noun) && !/^\p{Script=Han}/u.test(rest.slice(noun.length));
  });
}
